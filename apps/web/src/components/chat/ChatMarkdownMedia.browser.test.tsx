import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { markdownTree } from "~/markdown/wordsHast";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { downloadMedia } from "../media/mediaContent";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  assetMediaActionsSource,
  ChatMarkdownAssetImage,
  ChatMarkdownImage,
  markdownImageCopy,
} from "./ChatMarkdownMedia";

// Every evaluation of the URL query is one mint: the first read, then one per refresh.
const assetQuery = vi.hoisted(() => ({ mints: 0 }));
vi.mock(import("~/state/assets"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const { Cause } = await import("effect");
  const createUrl = Atom.family((key: string) =>
    Atom.make(() => {
      if (key.includes("missing.png"))
        return AsyncResult.failure<never, never>(Cause.die("missing"));
      if (key.includes("pending.png")) return AsyncResult.initial(true);
      assetQuery.mints += 1;
      return AsyncResult.success({
        relativeUrl:
          "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
    }).pipe(Atom.keepAlive),
  );
  const actual = await original();
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: (target: { readonly input: unknown }) => createUrl(JSON.stringify(target.input)),
    },
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const { Option } = await import("effect");
  const { PrimaryConnectionTarget } = await import("@t3tools/client-runtime/connection");
  const { EnvironmentId } = await import("@t3tools/contracts");
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Local",
    httpBaseUrl: "http://localhost:1",
    wsBaseUrl: "ws://localhost:1",
  });
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  return {
    ...(await original()),
    usePreparedConnection: () => Option.some(prepared),
  };
});
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

describe("ChatMarkdownAssetImage", () => {
  it("does not re-mint an unchanged workspace image's URL on remount", async () => {
    assetQuery.mints = 0;
    const image = (
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "docs/diagram.png",
        }}
        alt="diagram"
        workspaceMutationId="mutation-1"
      />
    );

    {
      await using screen = await render(image);
      await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    }
    // The first mount at a known revision re-mints the cached URL once.
    expect(assetQuery.mints).toBe(2);

    await using screen = await render(<ChatMarkdownAssetImage {...image.props} />);
    await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    expect(assetQuery.mints).toBe(2);
  });

  it("keeps an unavailable small image's message readable despite its recorded size", async () => {
    await using screen = await render(
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "media-file",
          threadId: ThreadId.make("thread-1"),
          path: "/repo/missing.png",
        }}
        alt="missing icon"
        knownSize={{ width: 16, height: 16 }}
      />,
    );
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>('[role="alert"]');
      expect(element).toBeTruthy();
      return element!;
    });
    expect(frame.style.width).toBe("");
    expect(frame.style.aspectRatio).toBe("");
  });

  it("reserves the recorded size before the asset URL arrives", async () => {
    await using screen = await render(
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "media-file",
          threadId: ThreadId.make("thread-1"),
          path: "/repo/pending.png",
        }}
        alt="pending shot"
        knownSize={{ width: 200, height: 100 }}
      />,
    );
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>('[style*="aspect-ratio"]');
      expect(element).toBeTruthy();
      return element!;
    });
    expect(frame.style.aspectRatio.replaceAll(" ", "")).toBe("200/100");
  });
});

describe("ChatMarkdown", () => {
  it("sizes a local image from its message's recorded sizes while the URL is pending", async () => {
    await using screen = await render(
      <ChatMarkdown
        text="![pending](<./my pending.png>)"
        cwd="/repo"
        threadRef={{
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
        }}
        mediaSizes={{ "./my pending.png": { width: 300, height: 100 } }}
      />,
    );
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>('[style*="aspect-ratio"]');
      expect(element).toBeTruthy();
      return element!;
    });
    expect(frame.style.aspectRatio.replaceAll(" ", "")).toBe("300/100");
  });
});

describe("ChatMarkdownImage", () => {
  it.each([true, false])(
    "closing cancels its own request but not a save, and reopening loads again (standalone: %s)",
    async (standalone) => {
      const session = cdp();
      // The dev server remembers answered URLs, so each attempt has its own.
      const src = `/__test-pending/chat.png?${Math.random()}`;
      // Await the CDP events themselves: on a busy runner they arrive later than waitFor's 1s.
      const images = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
      const save = Promise.withResolvers<string>();
      let imageCount = 0;
      const sent = (event: { requestId: string; type?: string; request: { url: string } }) => {
        if (!event.request.url.endsWith(src)) return;
        if (event.type === "Image") images[imageCount++]?.resolve(event.requestId);
        else save.resolve(event.requestId);
      };
      const cancelled = new Set<string>();
      const firstCancelled = Promise.withResolvers<void>();
      const failed = (event: { requestId: string; canceled?: boolean }) => {
        if (!event.canceled) return;
        cancelled.add(event.requestId);
        void images[0]!.promise.then((first) => {
          if (event.requestId === first) firstCancelled.resolve();
        });
      };
      session.on("Network.requestWillBeSent", sent);
      session.on("Network.loadingFailed", failed);
      using saved = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      const image = (
        <ChatMarkdownImage
          src={src}
          alt="shot"
          standalone={standalone}
          copyMarkdown={undefined}
          actionsSource={{ kind: "image", name: "shot.png", src }}
        />
      );
      await session.send("Network.enable");
      try {
        let saving: Promise<void>;
        let saveRequest: string;
        {
          await using _screen = await render(image);
          await images[0]!.promise;
          saving = downloadMedia(src, "shot.png");
          saveRequest = await save.promise;
        }
        await firstCancelled.promise;
        expect(imageCount).toBe(1);

        await fetch(src, { method: "POST" });
        await saving;
        expect(cancelled).not.toContain(saveRequest);
        expect(saved).toHaveBeenCalledOnce();

        await using _reopened = await render(image);
        await images[1]!.promise;
      } finally {
        session.off("Network.requestWillBeSent", sent);
        session.off("Network.loadingFailed", failed);
        await session.send("Network.disable");
      }
    },
  );
});

describe("markdownImageCopy", () => {
  it("copies an image whose path has a space as Markdown that is still that image", () => {
    // Raw HTML <img> and <picture> sources reach the copy with the space unencoded.
    const copied = markdownImageCopy("Shot", "/work/my shot.png", undefined);
    const [block] = markdownTree(copied).children;
    const images =
      block?.type === "element" && block.tagName === "p"
        ? block.children.filter((node) => node.type === "element" && node.tagName === "img")
        : [];
    expect(
      images.map((image) => image.type === "element" && decodeURI(String(image.properties.src))),
    ).toEqual(["/work/my shot.png"]);
  });

  it("keeps the title of an image without a source", () => {
    expect(markdownImageCopy("Shot", "", 'my "caption"')).toBe('![Shot](<> "my \\"caption\\"")');
  });
});

it("opens the project's image in a folder named ~, not the one in the home folder", () => {
  const threadId = ThreadId.make("thread-1");
  const environmentId = EnvironmentId.make("environment-1");
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  assetMediaActionsSource({
    environmentId,
    resource: { _tag: "workspace-file", threadId, path: "~/shot.png" },
    kind: "image",
    name: "shot.png",
    src: null,
    workspaceRoot: "/repo",
  }).onOpenFile?.();
  expect(openFile).toHaveBeenCalledExactlyOnceWith({ environmentId, threadId }, "./~/shot.png");
});
