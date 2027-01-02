import { MISSING_FILE_ACCESS_MESSAGE } from "@t3tools/client-runtime/state/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import type { ComponentProps, ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";
import "../index.css";

import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { filesystemEnvironment } from "../state/filesystem";
import {
  hostRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import type { MarkdownExtensions } from "../markdown/wordsHast";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import {
  captureAssistantMessageOpening,
  resolveAssistantCitationRange,
} from "~/lib/assistantTextSelection";
import { collectThreadFindRanges } from "./chat/threadFindHighlights";
import { MarkdownFindContext } from "./chat/markdownFindContext";
import { HostImageUrlContext } from "./chat/hostImageUrl";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { markdownTree } from "../markdown/wordsHast";
import { initializeI18n } from "../i18n/initializeI18n";

const { workspaceSearch, filesystemMetadata } = vi.hoisted(() => ({
  workspaceSearch: vi.fn(),
  filesystemMetadata: vi.fn(),
}));
const parsedSources = vi.hoisted(() => [] as string[]);
const nativeFileDrag = vi.hoisted(() => ({ enabled: false }));
vi.mock(import("../useNativeFileDrag"), async (original) => {
  const actual = await original();
  return {
    useNativeFileDrag: (...args: Parameters<typeof actual.useNativeFileDrag>) => {
      const drag = actual.useNativeFileDrag(...args);
      return nativeFileDrag.enabled ? { ...drag, draggable: true } : drag;
    },
  };
});
vi.mock(import("../markdown/wordsHast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    wordsHast: (source, options) => {
      parsedSources.push(source);
      return actual.wordsHast(source, options);
    },
  };
});

const modelMentionScans = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("@t3tools/client-runtime/composer-model-mentions"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    collectComposerModelMentions: (text) => {
      modelMentionScans.count += 1;
      return actual.collectComposerModelMentions(text);
    },
  };
});

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: ((family: unknown) =>
    family === filesystemEnvironment.getMetadata ? filesystemMetadata : workspaceSearch) as never,
}));

const serverBrowserHost = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return Atom.keepAlive(Atom.make(new Map<string, unknown>()));
});
// Atoms derived from the server config run in the real registry over a missing config.
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const modelsConfig = Atom.make({
    environment: { platform: { os: "darwin" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  const hostConfig = (os: string, windowsDrivePaths: boolean) =>
    Atom.make({
      environment: { platform: { os }, capabilities: { windowsDrivePaths } },
      availableEditors: [],
      settings: { providerInstances: {} },
      providers: [],
    });
  const hostConfigs: Record<string, ReturnType<typeof hostConfig>> = {
    "host-linux": hostConfig("linux", false),
    "host-windows": hostConfig("windows", true),
  };
  return {
    ...actual,
    environmentServerConfigsAtom: serverBrowserHost as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) =>
        environmentId === "models"
          ? modelsConfig
          : (hostConfigs[environmentId] ?? noConfig)) as never,
    },
  };
});
vi.mock(import("../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
    readPreparedConnection: ((environmentId: unknown) =>
      environmentId === "media" ? { httpBaseUrl: "http://media.test" } : null) as never,
  };
});
const deniedEnvironmentId = vi.hoisted(() => "denied-environment");
vi.mock(import("../state/filesystem"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFilesystemReadAccess: ((environmentId: EnvironmentId | null) =>
      environmentId === deniedEnvironmentId
        ? { canReadFiles: false, isPending: false, error: null }
        : actual.useFilesystemReadAccess(environmentId)) as never,
  };
});
const localEnvironmentId = vi.hoisted(() => "local-environment" as EnvironmentId);
vi.mock(import("../state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  readLocalEnvironmentId: () => localEnvironmentId,
  isKnownEnvironment: (environmentId) => environmentId === "known-environment",
}));
const contextMenuChoice = vi.hoisted(() => ({ value: null as string | null }));
vi.mock(import("../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readLocalApi: (() =>
      contextMenuChoice.value === null
        ? actual.readLocalApi()
        : { contextMenu: { show: async () => contextMenuChoice.value } }) as never,
  };
});
const threadWorktrees = vi.hoisted(() => new Map<string, string>());
vi.mock(import("../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readThreadShell: ((ref: { threadId: string }) => {
      const worktreePath = threadWorktrees.get(ref.threadId);
      return worktreePath === undefined ? actual.readThreadShell(ref as never) : { worktreePath };
    }) as never,
  };
});
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
const { renderDiagram } = vi.hoisted(() => ({
  renderDiagram: vi.fn<(source: string) => Promise<string> | undefined>(),
}));
// Control rendering latency without running Mermaid layout.
vi.mock(import("./chat/MermaidDiagram"), async (original) => {
  const { use } = await import("react");
  return {
    ...(await original()),
    MermaidDiagram: ({ source }: { source: string }) => {
      const pending = renderDiagram(source);
      return <svg role="img" aria-label={pending ? use(pending) : "Diagram"} />;
    },
  };
});

const appearance = vi.hoisted(() => ({
  value: "light" as "light" | "dark",
  listeners: new Set<() => void>(),
}));
vi.mock(import("../hooks/useTheme"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    appearance.listeners.add(listener);
    return () => appearance.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useRenderedAppearance: () => useSyncExternalStore(subscribe, () => appearance.value),
  };
});

const settingsOverrides = vi.hoisted(() => ({ mathRenderingEnabled: false }));
vi.mock(import("../hooks/useSettings"), async (original) => {
  const actual = await original();
  type Settings = ReturnType<typeof actual.getClientSettings>;
  function useClientSettings<T = Settings>(select?: (settings: Settings) => T): T {
    const settings = { ...actual.getClientSettings(), ...settingsOverrides };
    return select ? select(settings) : (settings as T);
  }
  return { ...actual, useClientSettings };
});

import ChatMarkdown from "./ChatMarkdown";
import { toastManager } from "./ui/toast";
import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
} from "@t3tools/shared/markdownClipboard";
import { AudioPreview } from "./files/AudioPreview";
import { FileLinkOpenerContext } from "./files/fileLinkOpener";

it("keeps compact audio playback loaded across signed URL renewals", async () => {
  const original =
    "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
  const renewed = `${original}#renewed`;
  const preview = (src: string, revision = "clip-v1") => (
    <AudioPreview compact name="clip.wav" src={src} revision={revision} />
  );
  await using screen = await render(preview(original));
  const audio = screen.container.querySelector("audio")!;
  await act(() => {
    audio.dispatchEvent(new Event("loadedmetadata"));
    audio.dispatchEvent(new Event("play"));
  });
  await screen.rerender(preview(renewed));
  expect(screen.container.querySelector("audio")).toBe(audio);
  expect(audio.getAttribute("src")).toBe(original);
  await expect.element(screen.getByRole("button", { name: "Pause clip.wav" })).toBeEnabled();
  await screen.rerender(preview(renewed, "clip-v2"));
  expect(screen.container.querySelector("audio")).not.toBe(audio);
  expect(screen.container.querySelector("audio")?.getAttribute("src")).toBe(renewed);
});

function setup() {
  appearance.value = "light";
  parsedSources.length = 0;
  settingsOverrides.mathRenderingEnabled = false;
  nativeFileDrag.enabled = false;
  renderDiagram.mockReset();
  threadWorktrees.clear();
  contextMenuChoice.value = null;
  workspaceSearch.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  filesystemMetadata.mockReset().mockResolvedValue(AsyncResult.success({ entries: [null] }));
}

function renderText(text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
  return render(<ChatMarkdown cwd="/tmp/project" text={text} {...props} />);
}

function buttonsLabelled(container: HTMLElement, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => button.getAttribute("aria-label") === label,
  );
}

const USER_MESSAGE = { userMessage: true };

it("keeps decimal markers in nested user lists while documents keep their counter styles", async () => {
  setup();
  const text = "1. Outer\n   1. Nested\n   7. Skipped\n      1. Deeper\n      4. Fourth";
  await using screen = await render(
    <div className="grid grid-cols-2 gap-8 p-8">
      <section>
        <h2>User message</h2>
        <ChatMarkdown
          cwd={undefined}
          text={text}
          className="user-message-markdown"
          extensions={USER_MESSAGE}
        />
      </section>
      <section>
        <h2>Markdown preview</h2>
        <ChatMarkdown cwd={undefined} text={text} />
      </section>
    </div>,
  );
  await expect.element(screen.getByText("User message", { exact: true })).toBeVisible();
  const [message, preview] = screen.container.querySelectorAll(".chat-markdown");
  expect(
    [...message!.querySelectorAll("ol")].map((list) => getComputedStyle(list).listStyleType),
  ).toEqual(["decimal", "decimal", "decimal"]);
  expect(
    [...preview!.querySelectorAll("ol")].map((list) => getComputedStyle(list).listStyleType),
  ).toEqual(["decimal", "lower-alpha", "lower-roman"]);
});

it("shows unavailable audio when a workspace embed has no thread", async () => {
  setup();
  await using screen = await renderText("![recording](clip.wav)");
  expect(screen.container.textContent).toContain("Audio unavailable");
  expect(screen.container.textContent).not.toContain("Loading audio");
  expect(screen.container.querySelector("audio")).toBeNull();
});

it("loads a host image through the page's own route when there is no environment", async () => {
  setup();
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hostImageUrl = vi.fn((_path: string) => pixel);
  await using screen = await render(
    <HostImageUrlContext value={hostImageUrl}>
      <ChatMarkdown cwd={undefined} text="![Shot](</work/my shot.png>)" />
    </HostImageUrlContext>,
  );
  await expect.element(screen.getByAltText("Shot")).toHaveAttribute("src", pixel);
  // Loaded images can be dragged out of the thread into other apps.
  await expect
    .poll(() => (screen.getByAltText("Shot").element() as HTMLImageElement).draggable)
    .toBe(true);
  expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
    new Set(["/work/my shot.png"]),
  );
});

it("opens a file URL and a Codex citation to an extensionless file outside known roots as files", async () => {
  setup();
  await using screen = await render(
    <ChatMarkdown
      cwd="/project"
      text={
        '[tool](file:///nix/store/test/bin/tool) and :codex-file-citation{path="/project/config"} and [page](/project/config)'
      }
    />,
  );
  await expect.element(screen.getByText("page")).toBeVisible();
  expect(
    [...screen.container.querySelectorAll(".chat-markdown-file-link")].map(
      (chip) => chip.textContent,
    ),
  ).toEqual(["tool", "config"]);
});

it("treats a thread link on the app's own origin as a thread, not a web page", async () => {
  setup();
  const origin = window.location.origin;
  const otherPort = new URL(origin);
  otherPort.port = String(Number(otherPort.port || 80) + 1);
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      text={[
        "- [Hosted](https://app.t3.codes/threads/env-1/thread-1)",
        `- [Short](${origin}/0b9f6c1e-3d52-4c7a-9e18-5f2a7d40c6b3/thread-1)`,
        `- [Canonical](${origin}/threads/env-1/thread-1)`,
        `- [Elsewhere](${otherPort.origin}/threads/env-1/thread-1)`,
      ].join("\n")}
    />,
  );
  await expect.element(screen.getByText("Elsewhere")).toBeVisible();
  const webLinks = [...screen.container.querySelectorAll("a[target=_blank]")].map(
    (anchor) => anchor.textContent,
  );
  expect(webLinks).toEqual(["Elsewhere"]);
});

it("keeps a same-origin file link a web link when its first segment names no environment", async () => {
  setup();
  const origin = window.location.origin;
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      environmentId={localEnvironmentId}
      text={[
        `- [Download APK](${origin}/build-shelf/Reader-a1b2.apk)`,
        `- [Manual](${origin}/build-shelf/manual)`,
        "- [Elsewhere](https://files.example.test/build-shelf/manual)",
      ].join("\n")}
    />,
  );
  await expect.element(screen.getByText("Elsewhere")).toBeVisible();
  const webLinks = [...screen.container.querySelectorAll("a[target=_blank]")].map((anchor) =>
    anchor.getAttribute("href"),
  );
  expect(webLinks).toEqual([
    `${origin}/build-shelf/Reader-a1b2.apk`,
    `${origin}/build-shelf/manual`,
    "https://files.example.test/build-shelf/manual",
  ]);
});

it("keeps another machine's localhost link a web page unless it names a known environment", async () => {
  setup();
  const text = `[Page](${window.location.origin}/users/42) [Thread](${window.location.origin}/threads/env-1/thread-1) [Known](${window.location.origin}/threads/known-environment/thread-1)`;
  const webLinks = (root: Element) =>
    [...root.querySelectorAll("a[target=_blank]")].map((anchor) => anchor.textContent);

  await using remote = await render(
    <ChatMarkdown cwd={undefined} environmentId={EnvironmentId.make("remote")} text={text} />,
  );
  await expect.element(remote.getByText("Page")).toBeVisible();
  expect(webLinks(remote.container)).toEqual(["Page", "Thread"]);

  await using local = await render(
    <ChatMarkdown cwd={undefined} environmentId={localEnvironmentId} text={text} />,
  );
  await expect.element(local.getByText("Thread")).toBeVisible();
  expect(webLinks(local.container)).toEqual(["Page"]);
});

it("loads the <picture> source for the current theme through the image route", async () => {
  setup();
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hostImageUrl = (path: string) => `${pixel}#${path}`;
  await using screen = await render(
    <HostImageUrlContext value={hostImageUrl}>
      <ChatMarkdown
        cwd={undefined}
        text={
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/work/dark.png"><img src="/work/light.png" alt="Shot"></picture>'
        }
      />
    </HostImageUrlContext>,
  );
  await expect
    .element(screen.getByAltText("Shot"))
    .toHaveAttribute("src", `${pixel}#/work/light.png`);

  await act(() => {
    appearance.value = "dark";
    for (const listener of appearance.listeners) listener();
  });
  await expect
    .element(screen.getByAltText("Shot"))
    .toHaveAttribute("src", `${pixel}#/work/dark.png`);
});

it("sizes a raw HTML image by width and height written with px units", async () => {
  setup();
  const largeImage = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"/>',
  )}`;
  await using screen = await render(
    <HostImageUrlContext value={() => largeImage}>
      <ChatMarkdown
        cwd={undefined}
        parseRawHtml
        text={
          '### PR Review in progress <img src="/work/spinner.gif" alt="spinner" width="14px" height="7px" />'
        }
      />
    </HostImageUrlContext>,
  );
  const image = screen.getByAltText("spinner");
  await expect.element(image).toHaveAttribute("src", largeImage);
  const element = image.element() as HTMLImageElement;
  await element.decode();
  const { width, height } = element.getBoundingClientRect();
  expect({ width, height }).toEqual({ width: 14, height: 7 });
});

it("fades a streaming reply's blocks in once, not again when it remounts", async () => {
  setup();
  const isFading = (element: Element) =>
    element.getAnimations().some((animation) => animation instanceof CSSTransition);
  const message = (
    <ChatMarkdown
      cwd="/tmp/project"
      text={"Finished block\n\nStill growing"}
      isStreaming
      streamingId="remounted-reply"
    />
  );
  {
    await using first = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={"Finished block\n\n"}
        isStreaming
        streamingId="remounted-reply"
      />,
    );
    await vi.waitFor(() =>
      expect(isFading(first.getByText("Finished block").element())).toBe(true),
    );
    await first.rerender(message);
    await vi.waitFor(() => expect(isFading(first.getByText("Still growing").element())).toBe(true));
  }
  await using screen = await render(message);
  await expect
    .element(screen.getByText("Still growing"))
    .toHaveStyle({ opacity: "1", transitionDuration: "0s" });
  expect(parsedSources.filter((source) => source.includes("Finished block"))).toHaveLength(1);
});

it("keeps the selection and the code block's wrapping when a reply finishes", async () => {
  setup();
  const text = "Select these words.\n\n```text\nlong line\n```\n\nLast paragraph.";
  const reply = (isStreaming: boolean) => (
    <ChatMarkdown
      cwd="/tmp/project"
      text={text}
      streamingId="finishing-reply"
      isStreaming={isStreaming}
    />
  );
  await using screen = await render(reply(true));
  await screen.getByRole("button", { name: "Disable line wrap" }).click();
  const wrapLines = screen.getByRole("button", { name: "Wrap lines" });
  await expect.element(wrapLines).toBeVisible();
  const paragraph = screen.getByText("Select these words.").element();
  const selection = window.getSelection()!;
  selection.selectAllChildren(paragraph);

  await screen.rerender(reply(false));
  expect(screen.getByText("Select these words.").element()).toBe(paragraph);
  expect(selection.toString()).toBe("Select these words.");
  await expect.element(wrapLines).toBeVisible();
  selection.removeAllRanges();
});

it("keeps a relative workflow run link in the app instead of opening a new window", async () => {
  setup();
  await using screen = await render(
    <ChatMarkdown cwd={undefined} text="[Open workflow run](/workflows?env=env-1&run=run-1)" />,
  );
  await expect.element(screen.getByText("Open workflow run")).toBeVisible();
  expect(screen.container.querySelectorAll("a[target=_blank]")).toHaveLength(0);
  await userEvent.click(screen.getByRole("link", { name: "Open workflow run" }));
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/workflows");
    expect(screen.router?.state.location.search).toMatchObject({ env: "env-1", run: "run-1" });
  });
});

it("reuses the parse of a remounted message that has stable extensions", async () => {
  setup();
  const extensions = { userMessage: true };
  const message = <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} />;
  {
    await using first = await render(
      <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} isStreaming />,
    );
    await first.rerender(message);
  }
  await using screen = await render(message);
  await expect.element(screen.getByText("Cached text")).toBeVisible();
  const parses = () => parsedSources.filter((source) => source === "Cached text").length;
  expect(parses()).toBe(1);
  await screen.rerender(
    <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={{ userMessage: true }} />,
  );
  expect(parses()).toBe(2);
});

it("highlights a code block's own source when an earlier block of the same length was cached", async () => {
  setup();
  const highlightedText = (container: HTMLElement) =>
    container.querySelector(".chat-markdown-shiki")?.textContent?.trim();
  // These two lines share a 32-bit FNV-1a hash and a length.
  const first = 'const commitSha = "f36a6d8fe0aa";';
  const second = 'const commitSha = "cb06f8d135b3";';
  // The block suspends until the shared highlighter loads, which can outlast vi.waitFor on a busy runner.
  await getSyntaxHighlighterPromise("ts");
  {
    await using screen = await renderText(`\`\`\`ts\n${first}\n\`\`\``);
    await vi.waitFor(() => expect(highlightedText(screen.container)).toBe(first));
  }
  await using screen = await renderText(`\`\`\`ts\n${second}\n\`\`\``);
  await vi.waitFor(() => expect(highlightedText(screen.container)).toBe(second));
});

describe("Markdown fence previews", () => {
  it.each(["markdown", "md"])(
    "switches a %s fence between source and rendered Markdown",
    async (language) => {
      setup();
      const source = "# Release notes\n\nThis is **ready**.";
      const text = [`\`\`\`${language}`, source, "```"].join("\n");
      const message = (isStreaming: boolean) => (
        <ChatMarkdown
          cwd="/tmp/project"
          text={text}
          isStreaming={isStreaming}
          previewMarkdownFences
        />
      );

      await using screen = await render(message(true));
      const showPreview = screen.getByRole("button", { name: "Show rendered markdown" });
      const heading = screen.getByRole("heading", { name: "Release notes" });
      await expect.element(showPreview).not.toBeInTheDocument();

      await screen.rerender(message(false));
      await expect.element(heading).not.toBeInTheDocument();
      await showPreview.click();
      await expect.element(heading).toBeVisible();
      expect(screen.container.querySelector("strong")?.textContent).toBe("ready");

      using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      await screen.getByRole("button", { name: "Copy code" }).click();
      expect(write).toHaveBeenCalledWith(source);

      await screen.getByRole("button", { name: "Show markdown source" }).click();
      await expect.element(heading).not.toBeInTheDocument();
      await expect.element(showPreview).toBeVisible();
    },
  );

  it("only offers previews for Markdown fences in enabled messages", async () => {
    setup();
    const text = "```md\n# Example\n```\n\n```text\n# Plain text\n```";
    await using screen = await renderText(text);
    expect(buttonsLabelled(screen.container, "Show rendered markdown")).toHaveLength(0);
    await screen.rerender(<ChatMarkdown cwd="/tmp/project" text={text} previewMarkdownFences />);
    expect(buttonsLabelled(screen.container, "Show rendered markdown")).toHaveLength(1);
  });
});

describe("ChatMarkdown raw HTML code block", () => {
  it("keeps the lines of a raw HTML code block split by <br>", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text={"<pre><code>npm install<br>npm test</code></pre>"} />,
    );

    await vi.waitFor(() =>
      expect(screen.container.querySelector(".chat-markdown-shiki")?.textContent).toBe(
        "npm install\nnpm test",
      ),
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await screen.getByRole("button", { name: "Copy code" }).click();
    expect(write).toHaveBeenCalledWith("npm install\nnpm test");
  });
});

describe("ChatMarkdown favicon privacy", () => {
  it("never fetches remote favicons for external links and renders local icons instead", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
    for (const url of [
      "http://192.168.1.10:8080",
      "http://localhost:3000",
      "http://home.arpa",
      "https://example.com",
      "https://github.com/pingdotgg/t3code/pull/1",
    ]) {
      await rerender(markdown(url));
      expect(container.querySelectorAll("img")).toHaveLength(0);
      expect(container.querySelector("a svg")).not.toBeNull();
    }
  });
});

describe("ChatMarkdown external link labels", () => {
  it("keeps a leading emoji whole", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text="[😀 Read the documentation](https://example.com)" />,
    );
    await vi.waitFor(() => {
      const link = screen.container.querySelector("a");
      expect(link?.textContent).toContain("😀 Read");
      const walker = document.createTreeWalker(link!, NodeFilter.SHOW_TEXT);
      const textNodes: string[] = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode.nodeValue ?? "");
      expect(textNodes.filter((node) => /\p{Surrogate}/u.test(node))).toEqual([]);
    });
  });
});

describe("ChatMarkdown link tooltips", () => {
  it("shows each link's address on one shared tooltip as the pointer moves between links", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text="[First](https://example.com/a) and [Second](https://example.org/b)"
      />,
    );
    await userEvent.hover(screen.getByRole("link", { name: /First/ }));
    await expect.element(page.getByText("https://example.com/a")).toBeVisible();
    await userEvent.hover(screen.getByRole("link", { name: /Second/ }));
    await expect.element(page.getByText("https://example.org/b")).toBeVisible();
    expect(document.querySelectorAll('[data-slot="tooltip-popup"]')).toHaveLength(1);
  });
});

describe("ChatMarkdown details", () => {
  it("opens collapsed details by click, and by keyboard without losing focus", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          "<details><summary>First</summary>\n\nHidden one\n\n</details>\n\n<details><summary>Second</summary>\n\nHidden two\n\n</details>"
        }
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "First" }));
    await expect.element(screen.getByText("Hidden one")).toBeVisible();
    await userEvent.tab();
    const second = screen.getByRole("button", { name: "Second" });
    await expect.element(second).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Hidden two")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Second" })).toHaveFocus();
  });

  it("keeps focus on the summary when collapsing details that started open", async () => {
    setup();
    await using screen = await renderText(
      "<details open><summary>First</summary>\n\nHidden one\n\n</details>",
    );
    await expect.element(screen.getByText("Hidden one")).toBeVisible();
    await userEvent.tab();
    const first = screen.getByRole("button", { name: "First" });
    await expect.element(first).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Hidden one")).not.toBeInTheDocument();
    await expect.element(first).toHaveFocus();
  });

  it("opens collapsed details on the first click after shifting under a resting pointer", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          "<details open><summary>First</summary>\n\nHidden one\n\n</details>\n\n<details><summary>Second</summary>\n\nHidden two\n\n</details>"
        }
      />,
    );
    const hiddenOne = screen.getByText("Hidden one");
    await expect.element(hiddenOne).toBeVisible();
    await userEvent.hover(hiddenOne);
    const { left, top, width, height } = hiddenOne.element().getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;

    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "First" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(hiddenOne).not.toBeInTheDocument();

    const second = screen.getByRole("button", { name: "Second" });
    await vi.waitFor(() => {
      expect(second.element().contains(document.elementFromPoint(x, y))).toBe(true);
    });

    await commands.pointerDown();
    await commands.pointerUp();

    await expect.element(screen.getByText("Hidden two")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Second" })).toHaveFocus();
  });
});

describe("ChatMarkdown streaming", () => {
  it("runs only a complete single-line shell block after a click", async () => {
    setup();
    const onRunShellCommand = vi.fn();
    const message = (text: string, isStreaming = false) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        isStreaming={isStreaming}
        onRunShellCommand={onRunShellCommand}
      />
    );
    await using screen = await render(message("```bash\necho hello\n```", true));
    const { container, rerender } = screen;
    const runButtons = () => buttonsLabelled(container, "Run in terminal");
    expect(runButtons()).toHaveLength(0);

    await rerender(message("```bash\necho hello\n```"));
    await act(async () => runButtons()[0]!.click());
    expect(onRunShellCommand).toHaveBeenCalledExactlyOnceWith("echo hello");

    for (const text of [
      "~~~bash\necho tilde\n~~~",
      "> ```bash\n> echo quote\n> ```",
      "````bash\necho four\n````",
      "- Command\n\n  ```bash\n  echo list\n  ```",
      "```bash\r\necho crlf\r\n```\r",
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(1);
    }

    for (const text of [
      "```bash\necho one\necho two\n```",
      "```typescript\necho hello\n```",
      "```bash\n\n```",
      "```bash\necho hello\n\n```",
      "```bash\necho hello\\\n```",
      "```bash\necho safe \u202e#\n```",
      "```bash\necho incomplete",
      "~~~bash\necho incomplete",
      "````bash\necho incomplete\n```",
      '<pre><code class="language-bash">echo html</code></pre>',
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(0);
    }
  });

  it("edits the current task text and marker after reusing a renderer", async () => {
    setup();
    let editedText: string | undefined;
    let rerender: (next: ReactElement) => Promise<void> = async () => {};
    const message = (text: string): ReactElement => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        onTaskListChange={({ markerOffset, checked }) => {
          editedText = setMarkdownTaskChecked(text, markerOffset, checked);
          void rerender(message(editedText));
        }}
      />
    );
    await using rendered = await render(message("- [ ] First\n- [ ] Second"));
    rerender = rendered.rerender;
    const { container } = rendered;
    const checkboxes = () => container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const original = checkboxes()[1]!;
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);

    await act(async () => original.click());
    expect(editedText).toBe("- [ ] A longer first task\n- [x] Second");
    await vi.waitFor(() => expect(checkboxes()[1]!.checked).toBe(true));
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);
    expect(checkboxes()[1]!.checked).toBe(false);
  });

  it("toggles a task only from its own checkbox, not a raw HTML one in the same item", async () => {
    setup();
    const text = "★ Insight ─────\n- [ ] Ship <input type=checkbox> QA\n─────\n\n1. [x] Done";
    const edits: string[] = [];
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        onTaskListChange={({ markerOffset, checked }) => {
          edits.push(setMarkdownTaskChecked(text, markerOffset, checked));
        }}
      />,
    );
    const [ship, raw, done] =
      screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => raw!.click());
    expect(edits).toEqual([]);
    await act(async () => ship!.click());
    await act(async () => done!.click());
    expect(edits).toEqual([text.replace("[ ]", "[x]"), text.replace("[x]", "[ ]")]);
  });

  it.each([
    ["read-only", undefined],
    ["editable", () => {}],
  ])(
    "unchecks the remaining %s task when the checked row above it is removed",
    async (_, onTaskListChange) => {
      setup();
      const message = (text: string) => (
        <ChatMarkdown cwd="/tmp/project" text={text} onTaskListChange={onTaskListChange} />
      );
      await using screen = await render(message("- [x] Completed item\n- [ ] Pending item"));
      await screen.rerender(message("- [ ] Pending item"));
      const checkboxes =
        screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(checkboxes).toHaveLength(1);
      expect(checkboxes[0]!.checked).toBe(false);
    },
  );
});

describe("ChatMarkdown workspace file opens", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("workspace"),
    threadId: ThreadId.make("thread"),
  };

  it("keeps a newer absolute file open when an earlier repo-relative lookup finishes", async () => {
    setup();
    const result = AsyncResult.success({
      entries: [{ path: "notes/a.md", kind: "file" }],
      truncated: false,
    });
    let resolvePending!: (value: typeof result) => void;
    const pending = new Promise<typeof result>((resolve) => {
      resolvePending = resolve;
    });
    workspaceSearch.mockReturnValueOnce(pending);
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText(
      "[Notes](physics/notes/a.md) and [Other](/elsewhere/b.md:9)",
      {
        cwd: "/school/physics",
        threadRef,
      },
    );
    const { container } = screen;
    const [notes, other] = container.querySelectorAll("a");
    await act(async () => notes!.click());
    expect(workspaceSearch).toHaveBeenCalledOnce();
    expect(openFile).not.toHaveBeenCalled();

    await act(async () => other!.click());
    await act(async () => resolvePending(result));

    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "/elsewhere/b.md", 9);
    expect(workspaceSearch).toHaveBeenCalledOnce();
  });

  it("opens a looked-up file through the opener of the surface it is shown on", async () => {
    setup();
    workspaceSearch.mockResolvedValue(
      AsyncResult.success({
        entries: [{ path: "packages/app/notes/a.md", kind: "file" }],
        truncated: false,
      }),
    );
    const openLink = vi.fn();
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await render(
      <FileLinkOpenerContext value={openLink}>
        <ChatMarkdown text="[Notes](notes/a.md:9)" cwd="/repo" threadRef={threadRef} />
      </FileLinkOpenerContext>,
    );
    await act(async () => screen.container.querySelector("a")!.click());
    await vi.waitFor(() =>
      expect(openLink).toHaveBeenCalledExactlyOnceWith(threadRef, "packages/app/notes/a.md", 9),
    );
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens a path from markdown rendered in another checkout under that checkout", async () => {
    setup();
    const scratchThread = { ...threadRef, threadId: ThreadId.make("scratch-thread") };
    threadWorktrees.set(scratchThread.threadId, "/scratch/thread");
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[State](packages/state/filesystem.ts)", {
      cwd: "/repo-a",
      threadRef: scratchThread,
    });
    // A text label is the link itself, with no file chip after it.
    expect([...screen.container.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "State",
    ]);
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        scratchThread,
        "/repo-a/packages/state/filesystem.ts",
        undefined,
      ),
    );
  });

  // regression: a side chat's panel is its parent's, which reads relative paths elsewhere
  it("opens a side chat's own file under the side chat's folder in the parent's panel", async () => {
    setup();
    const parentThread = { ...threadRef, threadId: ThreadId.make("parent-thread") };
    const sideThread = { ...threadRef, threadId: ThreadId.make("side-thread") };
    threadWorktrees.set(parentThread.threadId, "/scratch/side");
    threadWorktrees.set(sideThread.threadId, "/scratch/side");
    using _hosted = { [Symbol.dispose]: hostRightPanel(sideThread, parentThread) };
    await using screen = await renderText(
      "[example](/scratch/side/example.txt:10)\n\n![shot](shot.png)",
      {
        cwd: "/scratch/side",
        threadRef: sideThread,
      },
    );
    // Move the parent after mounting so memoized media rows must resolve the host root on click.
    threadWorktrees.set(parentThread.threadId, "/repo-parent");
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/example.txt", 10]);

    contextMenuChoice.value = "open-file";
    await act(async () =>
      screen.container
        .querySelector('[data-markdown-copy="![shot](shot.png)"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(2));
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/shot.png"]);
  });

  // regression: a reply cites a file its delegate wrote with a leading `./`
  it("opens a ./ path from the agent's folders without searching for it", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path.startsWith("/child/") ? { kind: "file" } : null)),
      }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`./src/newFile.ts:12` and `././src/newFile.ts`", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/child"]] }),
    });
    const opened = [];
    for (const link of screen.container.querySelectorAll("a")) {
      await act(async () => link.click());
      await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(opened.length + 1));
      opened.push(openFile.mock.lastCall?.slice(1));
    }

    expect(opened).toEqual([
      ["/child/src/newFile.ts", 12],
      ["/child/src/newFile.ts", undefined],
    ]);
    expect(workspaceSearch).not.toHaveBeenCalled();
  });

  // regression: a Windows host finds a file under any case, in a folder `git -C` named too
  it("opens the workspace's file under another case before one where git -C ran", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) =>
          path.startsWith("C:\\other") ? { kind: "file" } : null,
        ),
      }),
    );
    workspaceSearch.mockResolvedValue(
      AsyncResult.success({ entries: [{ path: "packages/app/SRC/utils.ts", kind: "file" }] }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`src/utils.ts`", {
      cwd: "C:\\chat",
      threadRef,
      agentDirectories: () => ({ worked: [], git: () => ["C:\\other"] }),
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["packages/app/SRC/utils.ts", undefined]);
  });

  it("opens the project's file in a folder named ~, not the one in the home folder", async () => {
    setup();
    workspaceSearch.mockResolvedValue(
      AsyncResult.success({ entries: [{ path: "~/src/utils.ts", kind: "file" }] }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`src/utils.ts`", { cwd: "/repo", threadRef });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["./~/src/utils.ts", undefined]);
  });

  // regression: a path in a delegate's worktree opens from the group read after the visited folders
  it("opens a path from a delegate's worktree once the folders the agent visited miss", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) =>
          path.startsWith("/delegate/") ? { kind: "file" } : null,
        ),
      }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[Report](docs/report.md)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/visited"], async () => ["/delegate"]] }),
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/delegate/docs/report.md", undefined]);
  });

  // regression: a task delegated to another environment wrote its files on that host
  it("says a file is out of reach when only a task on another environment can have it", async () => {
    setup();
    using add = vi.spyOn(toastManager, "add");
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[Report](docs/report.md)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => [], async () => []] }),
      agentHasRemoteDelegates: () => true,
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
    expect(add.mock.lastCall?.[0]).toMatchObject({ type: "warning" });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("still opens a file that is here when a task also runs on another environment", async () => {
    setup();
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    using add = vi.spyOn(toastManager, "add");
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[Report](docs/report.md)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => [], async () => []] }),
      agentHasRemoteDelegates: () => true,
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    ["its own panel", "thread-own-panel", false],
    ["its parent's panel from a side chat", "thread-side-chat", true],
  ])(
    "keeps a file opened elsewhere in %s when an earlier link lookup finishes",
    async (_, threadId, sideChat) => {
      setup();
      const host = { environmentId: threadRef.environmentId, threadId: ThreadId.make(threadId) };
      const linkRef = sideChat ? { ...host, threadId: ThreadId.make(`${threadId}-guest`) } : host;
      using _hosted = { [Symbol.dispose]: sideChat ? hostRightPanel(linkRef, host) : () => {} };
      const result = AsyncResult.success({
        entries: [{ path: "notes/cited-note.txt", kind: "file" }],
        truncated: false,
      });
      const { promise: pending, resolve: resolvePending } = Promise.withResolvers<typeof result>();
      workspaceSearch.mockReturnValueOnce(pending);
      await using screen = await renderText("[Cited](cited-note.txt)", {
        cwd: "/repo",
        threadRef: linkRef,
      });
      await act(async () => screen.container.querySelector("a")!.click());
      expect(workspaceSearch).toHaveBeenCalledOnce();

      useRightPanelStore.getState().openFile(host, "picker-note.txt");
      await act(async () => resolvePending(result));

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, host),
      ).toMatchObject({ kind: "file", relativePath: "picker-note.txt" });
    },
  );

  it.each([
    ["open a link in another panel", "separate-panels"],
    ["unhost the side chat", "unhosted-side-chat"],
  ] as const)("keeps a citation in its original panel scope if you %s", async (action, scope) => {
    setup();
    const host = { ...threadRef, threadId: ThreadId.make(`${scope}-host`) };
    const guest = { ...threadRef, threadId: ThreadId.make(`${scope}-guest`) };
    const other = { ...threadRef, threadId: ThreadId.make(`${scope}-other`) };
    const unhost = hostRightPanel(guest, host);
    using _hosted = { [Symbol.dispose]: unhost };
    const result = AsyncResult.success({
      entries: [{ path: "notes/cited-note.txt", kind: "file" }],
      truncated: false,
    });
    const { promise: pending, resolve: resolvePending } = Promise.withResolvers<typeof result>();
    workspaceSearch.mockReturnValueOnce(pending);
    await using screen = await render(
      <>
        <ChatMarkdown cwd="/repo" threadRef={guest} text="[Cited](cited-note.txt)" />
        <ChatMarkdown cwd="/repo" threadRef={other} text="[Other](/elsewhere/other.md)" />
      </>,
    );
    const [cited, otherLink] = screen.container.querySelectorAll("a");
    await act(async () => cited!.click());
    expect(workspaceSearch).toHaveBeenCalledOnce();
    if (action === "open a link in another panel") {
      await act(async () => otherLink!.click());
    } else {
      unhost();
    }
    await act(async () => resolvePending(result));

    const { byThreadKey } = useRightPanelStore.getState();
    expect(selectActiveRightPanelSurface(byThreadKey, guest)).toBeNull();
    if (action === "unhost the side chat") {
      expect(selectActiveRightPanelSurface(byThreadKey, host)).toBeNull();
    } else {
      expect(selectActiveRightPanelSurface(byThreadKey, host)).toMatchObject({
        kind: "file",
        relativePath: "notes/cited-note.txt",
      });
      expect(selectActiveRightPanelSurface(byThreadKey, other)).toMatchObject({
        kind: "file",
        relativePath: "/elsewhere/other.md",
      });
    }
  });
});

describe("ChatMarkdown skill chips", () => {
  it("shows the skill's details and opens its instructions, closing the details", async () => {
    setup();
    const threadRef = {
      environmentId: EnvironmentId.make("workspace"),
      threadId: ThreadId.make("thread"),
    };
    await using screen = await renderText("Run $review now", {
      threadRef,
      skills: [
        {
          name: "review",
          displayName: "Review",
          description: "Reviews the current branch.",
          path: "/skills/review/SKILL.md",
          enabled: true,
        },
      ],
    });
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await userEvent.click(screen.getByRole("button", { name: "Skill Review. Show details" }));
    await expect.element(page.getByText("Reviews the current branch.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "View instructions" }));

    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "/skills/review/SKILL.md");
    await expect.element(page.getByText("Reviews the current branch.")).not.toBeInTheDocument();
  });

  it("names a mentioned model as its provider does, without a thread", async () => {
    setup();
    await using screen = await renderText("Ask (model:codex/gpt-6.1), not model:openai/gpt-4o.", {
      environmentId: EnvironmentId.make("models"),
    });

    await expect
      .element(screen.getByRole("button", { name: "Model GPT-6.1. Show details" }))
      .toBeVisible();
    expect(buttonsLabelled(screen.container, "Model gpt-4o. Show details")).toEqual([]);
    expect(screen.container.textContent).toBe("Ask (GPT-6.1), not model:openai/gpt-4o.");
  });
});

describe("ChatMarkdown headings", () => {
  it("keeps user-content in authored fragments distinct from the sanitizer prefix", async () => {
    setup();
    await using screen = await renderText(
      "[Open deployment](#deployment)\n\n" +
        "[Open user content deployment](#user-content-deployment)\n\n" +
        "## Deployment\n\n## User Content Deployment",
    );
    const [deployment, userContentDeployment] = screen.container.querySelectorAll("h2");
    using scrollDeployment = vi.spyOn(deployment!, "scrollIntoView");
    using scrollUserContentDeployment = vi.spyOn(userContentDeployment!, "scrollIntoView");

    await userEvent.click(screen.getByRole("link", { name: "Open deployment" }));
    await userEvent.click(screen.getByRole("link", { name: "Open user content deployment" }));

    expect(scrollDeployment).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(scrollUserContentDeployment).toHaveBeenCalledExactlyOnceWith({ block: "start" });
  });

  it("keeps insight streaming, reference links, and heading anchors in one message", async () => {
    setup();
    const rule = "─".repeat(20);
    const text = `## Setup\n\nBefore [source][src].\n\n★ Insight ${rule}\nA **streaming** note.`;
    const message = (text: string, isStreaming: boolean) => (
      <ChatMarkdown
        cwd={undefined}
        text={text}
        renderInsights
        lineBreaks
        isStreaming={isStreaming}
      />
    );
    await using screen = await render(message(text, true));
    await expect.element(screen.getByRole("note")).toHaveTextContent("Insight A streaming note.");
    await screen.rerender(
      message(
        `${text}\n${rule}\n\n## Setup\n\nAfter [source][src].\n\n[src]:\n  https://example.com`,
        false,
      ),
    );
    await expect.element(screen.getByRole("note")).toHaveTextContent("Insight A streaming note.");
    expect([...screen.container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "user-content-setup",
      "user-content-setup-1",
    ]);
    expect(
      [...screen.container.querySelectorAll("a")].filter(
        (link) => link.href === "https://example.com/",
      ),
    ).toHaveLength(2);
    await expect.element(screen.getByRole("note")).not.toHaveTextContent("After");
  });

  it("never gives two headings the same id, even when a suffix matches another heading", async () => {
    setup();
    await using screen = await renderText(
      '## Setup\n\n## Setup\n\n## Setup-1\n\n<h2 id="install-1">Pinned</h2>\n\n## Install\n\n## Install',
      { parseRawHtml: true },
    );
    const { container } = screen;
    expect([...container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "user-content-setup",
      "user-content-setup-1",
      "user-content-setup-1-1",
      "user-content-install-1",
      "user-content-install",
      "user-content-install-2",
    ]);
  });

  it("names a linked audio file by its decoded filename and plays the escaped URL", async () => {
    setup();
    // The real host answers 404, which would swap the player for its failed state mid-test.
    using _errors = stubMediaErrors();
    await using screen = await renderText(
      "![](https://example.com/My%20Song.mp3?v=1)\n\n![](https://example.com/bad%E0%A4%A.mp3)",
    );

    await vi.waitFor(() => {
      const audio = [...screen.container.querySelectorAll("audio")];
      expect(audio.map((element) => element.getAttribute("aria-label"))).toEqual([
        "My Song.mp3",
        "bad%E0%A4%A.mp3",
      ]);
      expect(audio[0]!.getAttribute("src")).toBe("https://example.com/My%20Song.mp3?v=1");
    });
  });
});

function stubMediaErrors() {
  const swallow = (event: Event) => {
    if (event.target instanceof HTMLMediaElement) event.stopImmediatePropagation();
  };
  window.addEventListener("error", swallow, { capture: true });
  return {
    [Symbol.dispose]: () => window.removeEventListener("error", swallow, { capture: true }),
  };
}

describe("ChatMarkdown media previews", () => {
  it("previews a media link from the agent's working directory it names", async () => {
    setup();
    const threadRef = { environmentId: EnvironmentId.make("media"), threadId: ThreadId.make("t") };
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path === "/agent/shot.png" ? { kind: "file" } : null)),
      }),
    );
    await using screen = await renderText("[Shot](shot.png)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/agent"]] }),
    });
    contextMenuChoice.value = "preview-media";
    await act(async () =>
      screen.container
        .querySelector("a")!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() =>
      expect(workspaceSearch).toHaveBeenCalledWith({
        environmentId: threadRef.environmentId,
        input: { resource: expect.objectContaining({ path: "/agent/shot.png" }) },
      }),
    );
  });
});

describe("ChatMarkdown model mentions", () => {
  it("renders a model mention in a table cell as a chip, as in a paragraph", async () => {
    setup();
    await using screen = await renderText(
      "Use model:codex/gpt-6.1 here.\n\n| Delegate | Score |\n| --- | --- |\n| model:codex/gpt-6.1 | 9.5/10 |",
      { environmentId: EnvironmentId.make("models") },
    );

    const paragraph = screen.container.querySelector("p")!;
    const cell = screen.container.querySelector("td")!;
    expect(buttonsLabelled(paragraph, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(buttonsLabelled(cell, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(cell.textContent).not.toContain("model:codex/gpt-6.1");
  });

  it("renders a model in curly quotes or before ’s as a chip and keeps the punctuation", async () => {
    setup();
    await using screen = await renderText(
      "Ask “model:codex/gpt-6.1” for model:codex/gpt-6.1’s view.",
      {
        environmentId: EnvironmentId.make("models"),
      },
    );

    const paragraph = screen.container.querySelector("p")!;
    await vi.waitFor(() =>
      expect(buttonsLabelled(paragraph, "Model GPT-6.1. Show details")).toHaveLength(2),
    );
    expect(paragraph.textContent).toMatch(/^Ask “.*” for .*’s view\.$/);
    expect(paragraph.textContent).not.toContain("model:");
  });

  it("reclassifies chips only when the skills change, not on every renderer update", async () => {
    setup();
    const text = "Plain words.\n\n- Use $design here.\n  - Nested item.";
    const noSkills: NonNullable<ComponentProps<typeof ChatMarkdown>["skills"]> = [];
    const message = (skills = noSkills) => (
      <ChatMarkdown cwd="/tmp/project" text={text} skills={skills} onRunShellCommand={() => {}} />
    );
    await using screen = await render(message());
    const item = () => screen.container.querySelector("li")!;
    expect(item().textContent).toContain("$design");

    modelMentionScans.count = 0;
    await screen.rerender(message());
    expect(modelMentionScans.count).toBe(0);

    const skills = [
      { name: "design", displayName: "Design", path: "/skills/design/SKILL.md", enabled: true },
    ];
    await screen.rerender(message(skills));
    expect(item().textContent).not.toContain("$design");
    expect(item().textContent).toContain("Design");
    await screen.rerender(message());
    expect(item().textContent).toContain("$design");
  });
});

// A footnote ties the blocks together, so each update parses the whole reply and reuses its nodes.
describe("ChatMarkdown nodes reused while a reply streams", () => {
  const reply = (text: string, props: Partial<ComponentProps<typeof ChatMarkdown>> = {}) => (
    <ChatMarkdown cwd="/tmp/project" text={text} isStreaming {...props} />
  );
  const NOTE = "Noted[^n].\n\n[^n]: The note.\n\n";

  it.each([
    ["a fence", "Run `a.ts`:\n\n```sh\necho [x](y)\n```\n\nDone [z](src/z.ts).\n"],
    ["a table", "| a | b |\n| - | - |\n| [x](src/x.ts) | `src/y.ts` |\n\nAfter **it**.\n"],
    ["links", "See [docs](https://a.test/d), [x](/p/one/i.ts) and [y](/p/two/i.ts).\n"],
    ["a late definition and footnote", "Use [ref][r] here[^z].\n\n[r]: src/r.ts\n[^z]: Last.\n"],
    ["math", "So $x_1$ and\n\n$$\na + b\n$$\n\nholds.\n"],
  ])("show %s as a reply opened at that point does", async (_, body) => {
    setup();
    settingsOverrides.mathRenderingEnabled = true;
    await getSyntaxHighlighterPromise("sh");
    const text = NOTE + body;
    const steps: string[] = [];
    for (let end = NOTE.length; end < text.length; end += 3) steps.push(text.slice(0, end));
    steps.push(text);
    const shown = (container: HTMLElement) =>
      container.querySelector(".chat-markdown")!.innerHTML.replaceAll(/_r_\w+_/g, "id");
    // Each opens alone and unmounts first, so the streamed reply below cannot share its nodes.
    const opened: string[] = [];
    for (const step of steps) {
      await using screen = await render(reply(step));
      opened.push(shown(screen.container));
    }
    await using streamed = await render(reply(""));
    for (const [index, step] of steps.entries()) {
      await streamed.rerender(reply(step));
      expect(shown(streamed.container), step).toBe(opened[index]);
    }
  });

  it("are checked for chips once, not again on each update", async () => {
    setup();
    const text = `${NOTE}${Array.from({ length: 40 }, (_, index) => `Plain paragraph ${index}.`).join("\n\n")}`;
    await using screen = await render(reply(text));
    const first = screen.getByText("Plain paragraph 0.").element();
    modelMentionScans.count = 0;
    await screen.rerender(reply(`${text}\n\nOne more`));
    expect(modelMentionScans.count).toBeLessThan(10);
    expect(screen.getByText("Plain paragraph 0.").element()).toBe(first);
    await expect.element(screen.getByText("One more")).toBeVisible();
  });

  it("name an earlier file apart once a second file with its name arrives", async () => {
    setup();
    const chips = (container: HTMLElement) =>
      [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) => chip.textContent);
    const text = `${NOTE}Open [index.ts](/p/one/index.ts)`;
    await using screen = await render(reply(text));
    expect(chips(screen.container)).toEqual(["index.ts"]);
    await screen.rerender(reply(`${text} and [index.ts](/p/two/index.ts)`));
    expect(chips(screen.container)).toHaveLength(2);
    expect(new Set(chips(screen.container)).size).toBe(2);
    expect(chips(screen.container)[0]).toContain("one");
    await screen.rerender(reply(text));
    expect(chips(screen.container)).toEqual(["index.ts"]);
  });

  it("copy a file link as it was written", async () => {
    setup();
    const copied = (container: HTMLElement) =>
      container.querySelector(".chat-markdown-file-link")!.getAttribute("data-markdown-copy") ??
      container
        .querySelector(".chat-markdown-file-link")!
        .closest("[data-markdown-copy]")!
        .getAttribute("data-markdown-copy");
    const text = `${NOTE}Open [a.ts](<src/a.ts>`;
    await using screen = await render(reply(text));
    await screen.rerender(reply(`${text})`));
    await screen.rerender(reply(`${text}) and more`));
    expect(copied(screen.container)).toBe("[a.ts](<src/a.ts>)");
  });

  it("open a file under the working folder they are shown with now", async () => {
    setup();
    const threadRef = {
      environmentId: EnvironmentId.make("workspace"),
      threadId: ThreadId.make("moved-thread"),
    };
    threadWorktrees.set(threadRef.threadId, "/scratch/thread");
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    const text = `${NOTE}[State](src/state.ts)\n\nand`;
    await using screen = await render(reply(text, { cwd: "/repo-a", threadRef }));
    await screen.rerender(reply(`${text} more`, { cwd: "/repo-b", threadRef }));
    await act(async () => screen.getByText("State").element().closest("a")!.click());
    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        threadRef,
        "/repo-b/src/state.ts",
        undefined,
      ),
    );
  });

  it("show an image whose link arrives after later text", async () => {
    setup();
    const pixel = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
    const message = (end: string, url: string | null) => (
      <HostImageUrlContext value={(path) => (url === null ? "" : `${url}#${path}`)}>
        {reply(`${NOTE}![Shot](/work/shot.png)\n\n${end}`)}
      </HostImageUrlContext>
    );
    await using screen = await render(message("a", null));
    await screen.rerender(message("ab", null));
    await screen.rerender(message("ab", pixel));
    await expect
      .element(screen.getByAltText("Shot"))
      .toHaveAttribute("src", `${pixel}#/work/shot.png`);
  });

  it("follow the theme, skills and language", async () => {
    setup();
    const text = `${NOTE}> [!NOTE]\n> Use $design.\n\n`;
    const light = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
    const picture =
      '<picture><source media="(prefers-color-scheme: dark)" srcset="/work/dark.png"><img alt="Themed" src="/work/light.png"></picture>\n\n';
    const translations = await getTranslationsSnapshot("ja");
    const message = (
      end: string,
      props: Partial<ComponentProps<typeof ChatMarkdown>> = {},
      locale = "en",
    ) => (
      <GTProvider locale={locale} translations={locale === "ja" ? translations : {}}>
        <HostImageUrlContext value={(path) => `${light}#${path}`}>
          {reply(text + picture + end, props)}
        </HostImageUrlContext>
      </GTProvider>
    );
    await using screen = await render(message("a"));
    const themed = screen.getByAltText("Themed");
    await expect.element(themed).toHaveAttribute("src", `${light}#/work/light.png`);
    await act(() => {
      appearance.value = "dark";
      for (const listener of appearance.listeners) listener();
    });
    await screen.rerender(message("ab"));
    await expect.element(themed).toHaveAttribute("src", `${light}#/work/dark.png`);

    expect(screen.container.textContent).toContain("$design");
    const skills = [
      { name: "design", displayName: "Design", path: "/skills/design/SKILL.md", enabled: true },
    ];
    await screen.rerender(message("abc", { skills }));
    expect(screen.container.textContent).not.toContain("$design");

    const label = () => screen.container.querySelector("[data-markdown-alert-label]")!.textContent;
    expect(label()).toBe("Note");
    try {
      await screen.rerender(message("abcd", { skills }, "ja"));
      expect(label()).not.toBe("Note");
    } finally {
      // GTProvider leaves its locale in a cookie; this sets it back to English.
      initializeI18n(() => {});
    }
  });
});

describe("ChatMarkdown inline code selection", () => {
  it("selects a whole inline snippet on double-click, but only a word in fenced code", async () => {
    setup();
    await using screen = await renderText(
      "Run `migration-gate --dry-run` first.\n\n```txt\nfenced-block word\n```",
    );
    await userEvent.dblClick(screen.getByText("migration-gate --dry-run"), {
      position: { x: 12, y: 8 },
    });
    expect(window.getSelection()?.toString()).toBe("migration-gate --dry-run");

    window.getSelection()?.removeAllRanges();
    const fenced = screen.container.querySelector("pre code")!;
    await userEvent.dblClick(fenced, { position: { x: 4, y: 4 } });
    expect(window.getSelection()?.toString()).toBe("fenced");
  });

  it("selects the whole line on triple-click beside a favicon link or a file chip", async () => {
    setup();
    await using screen = await renderText(
      "Before [docs](https://example.com/docs) after words\n\nBefore [App.tsx](/tmp/project/src/App.tsx) after words",
    );
    const tripleClickWord = async (paragraph: HTMLElement, word: string) => {
      const text = [...paragraph.childNodes].find((node) => node.textContent?.includes(word))!;
      const range = document.createRange();
      range.setStart(text, text.textContent!.indexOf(word));
      range.setEnd(text, text.textContent!.indexOf(word) + word.length);
      const wordBox = range.getBoundingClientRect();
      const paragraphBox = paragraph.getBoundingClientRect();
      window.getSelection()?.removeAllRanges();
      await userEvent.tripleClick(paragraph, {
        position: {
          x: wordBox.left - paragraphBox.left + wordBox.width / 2,
          y: wordBox.top - paragraphBox.top + wordBox.height / 2,
        },
      });
      return window.getSelection()?.toString().trim();
    };

    const paragraphs = screen.container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    const selections = [];
    const lines = [];
    for (const paragraph of paragraphs) {
      lines.push(paragraph.textContent?.trim(), paragraph.textContent?.trim());
      selections.push(
        await tripleClickWord(paragraph, "Before"),
        await tripleClickWord(paragraph, "after"),
      );
    }
    expect(selections).toEqual(lines);
  });

  it("selects the whole line on triple-click beside a desktop-draggable inline-code file chip", async () => {
    setup();
    // Desktop on macOS and Windows makes local file chips draggable for native file drags.
    nativeFileDrag.enabled = true;
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    await using screen = await renderText(
      "The template (`config/app.yaml.example`) and two docs still say 5 fps.",
      {
        threadRef: {
          environmentId: EnvironmentId.make("workspace"),
          threadId: ThreadId.make("thread"),
        },
      },
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("a.chat-markdown-file-link")?.getAttribute("draggable"),
      ).toBe("true"),
    );
    const paragraph = screen.container.querySelector("p")!;
    const text = [...paragraph.childNodes].find((node) =>
      node.textContent?.includes("and two docs"),
    )!;
    const range = document.createRange();
    range.setStart(text, text.textContent!.indexOf("and"));
    range.setEnd(text, text.textContent!.indexOf("and") + 3);
    const wordBox = range.getBoundingClientRect();
    const paragraphBox = paragraph.getBoundingClientRect();
    await userEvent.tripleClick(paragraph, {
      position: {
        x: wordBox.left - paragraphBox.left + wordBox.width / 2,
        y: wordBox.top - paragraphBox.top + wordBox.height / 2,
      },
    });
    expect(window.getSelection()?.toString().trim()).toBe(paragraph.textContent?.trim());
  });
});

describe("ChatMarkdown copy", () => {
  it("copies a fully selected callout as alert Markdown and a partial one as a quote", async () => {
    setup();
    await using screen = await renderText("> [!WARNING]\n> Back up first.");
    const [label, body] = screen.container.querySelectorAll('[role="note"] > p');
    const select = (startNode: Node, endNode: Node, endOffset: number) => {
      const range = document.createRange();
      range.setStart(startNode, 0);
      range.setEnd(endNode, endOffset);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return chatMarkdownClipboardPayload(selection)?.text;
    };
    const labelText = label!.lastChild!;
    const bodyText = body!.firstChild!;

    expect(select(labelText, bodyText, bodyText.textContent!.length)).toBe(
      "> [!WARNING]\n> Back up first.",
    );
    expect(select(labelText, bodyText, "Back up".length)).toBe("> [!WARNING]\n> Back up");
  });

  it.each([
    { text: "   Plan\nnext" },
    { text: "Plan\n            Deep\n                        Deeper" },
    { text: "Plan\n\tTabbed\n \t Mixed" },
    { text: "- item\n    more\n      deeper\n- next" },
    { text: "Plan\n   Step one\n        Detail a", from: "Step one" },
  ])(
    "copies and selects user lines the same whether their typed indentation shows: $text",
    async (copy) => {
      setup();
      const copied = async (extensions: MarkdownExtensions) => {
        await using screen = await renderText(copy.text, {
          className: "user-message-markdown",
          lineBreaks: true,
          parseRawHtml: false,
          extensions,
        });
        const range = document.createRange();
        range.selectNodeContents(screen.container);
        if (copy.from) {
          const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
          let line = walker.nextNode();
          while (line && !line.textContent!.includes(copy.from)) line = walker.nextNode();
          // Start mid-line, three characters into the line's text.
          range.setStart(line!, line!.textContent!.indexOf(copy.from) + 3);
        }
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        // A drag or anything else that reads the selection gets its text, not the copy payload.
        return { payload: chatMarkdownClipboardPayload(selection), selected: selection.toString() };
      };
      const shown = await copied({ userMessage: true, leadingWhitespace: true });
      // The user pipeline as it was before typed indentation was shown.
      expect(shown).toEqual(await copied({ userMessage: true }));
    },
  );

  it("copies part of inline code without prose escapes", async () => {
    setup();
    await using screen = await renderText("Read `items[0]*_x` and a*b*c.");
    const code = screen.container.querySelector("p code")!.firstChild!;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, "items[0]*_".length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("items[0]*_");
  });

  it("keeps a Windows drive path in a copied image's alt text", async () => {
    setup();
    await using screen = await renderText(
      String.raw`See ![C:\Users\alice\shot_1.png](missing.png) now.`,
    );
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  it("copies an image's literal character references as text", async () => {
    setup();
    await using screen = await renderText(
      'See ![Q&amp;amp;A](missing.png "Use &amp;copy; here") now.',
    );
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    expect(text).toBe('See ![Q\\&amp;A](missing.png "Use \\&copy; here") now.');
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  const PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  function copiedMarkdown(container: HTMLElement): string | undefined {
    const paragraph = container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return chatMarkdownClipboardPayload(selection)?.text;
  }

  const imageSourceCases: ReadonlyArray<{
    readonly label: string;
    readonly markdown: string;
    readonly copy: string;
    readonly pastedCopy?: string;
    readonly target?: string;
    readonly theme?: "dark";
  }> = [
    {
      label: "a literal character reference in a file name",
      markdown: "See ![Shot](Q&amp;amp;A.png) now.",
      copy: "![Shot](Q&amp;amp;A.png)",
      target: "/tmp/project/Q&amp;A.png",
    },
    {
      label: "an ordinary query ampersand in a URL",
      markdown: "See ![Shot](https://example.com/a.png?a=1&b=2) now.",
      copy: "![Shot](https://example.com/a.png?a=1&b=2)",
    },
    {
      label: "a drive path with a space and parentheses",
      markdown: String.raw`See ![Shot](<C:\My (Shots)\a.png>) now.`,
      copy: String.raw`![Shot](<C:\My%20(Shots)\a.png>)`,
      target: "C:/My (Shots)/a.png",
    },
    {
      label: "a non-drive backslash in a theme image",
      theme: "dark",
      markdown: String.raw`See <picture><source media="(prefers-color-scheme: dark)" srcset="dir\.t3\shot.png"><img src="fallback.png" alt="Shot"></picture> now.`,
      copy: String.raw`![Shot](dir\\.t3\\shot.png)`,
      pastedCopy: "![Shot](dir%5C.t3%5Cshot.png)",
      target: String.raw`/tmp/project/dir\.t3\shot.png`,
    },
  ];

  it.each(imageSourceCases)(
    "copies $label so the pasted image keeps its source",
    async ({ markdown, copy, pastedCopy = copy, target, theme }) => {
      setup();
      if (theme !== undefined) appearance.value = theme;
      const hostImageUrl = vi.fn((_path: string) => PIXEL);
      const renderImageMessage = (text: string) =>
        render(
          <HostImageUrlContext value={hostImageUrl}>
            <ChatMarkdown cwd="/tmp/project" text={text} />
          </HostImageUrlContext>,
        );
      const copyAttribute = (container: HTMLElement) =>
        container.querySelector("[data-markdown-copy]")?.getAttribute("data-markdown-copy");

      await using screen = await renderImageMessage(markdown);
      expect(copyAttribute(screen.container)).toBe(copy);
      expect(copiedMarkdown(screen.container)).toBe(`See ${copy} now.`);

      // Pasted back, the image still points at the same file.
      await using pasted = await renderImageMessage(`See ${copy} now.`);
      expect(copyAttribute(pasted.container)).toBe(pastedCopy);
      expect(copiedMarkdown(pasted.container)).toBe(`See ${pastedCopy} now.`);
      expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
        target === undefined ? new Set() : new Set([target]),
      );
    },
  );

  it.each([
    "See ![a\\*b\\*c](missing.png) now.",
    "See ![the \\`config\\` file](missing.png) now.",
    "See ![x \\~\\~old\\~\\~ y](missing.png) now.",
    "See ![\\_draft\\_ shot](missing.png) now.",
    "See ![\\<https://example.com\\> and \\<dev@example.com\\>](missing.png) now.",
    'See <img src="missing.png" alt="&amp;#10; one&#10;&#10;# two"> now.',
    'See <img src="missing.png" alt="Shot" title="one&#13;&#10;&#13;&#10;two"> now.',
    "See ![costs \\$a\\$ or \\$b\\$](missing.png) now.",
  ])("copies an image's literal Markdown as text: %s", async (source) => {
    setup();
    settingsOverrides.mathRenderingEnabled = true;
    await using screen = await renderText(source);
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  it.each([
    {
      source: "10. First\n11. Second\n12. Third\n\nAfter.",
      from: "Second",
      text: "11. Second\n12. Third\n\nAfter.",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D\n\nAfter.",
      from: "D",
      userMessage: true,
      text: "8. D\n\nAfter.",
    },
    {
      source: "1. Outer\n2. Next\n   1. Inner\n   2. Deeper\n\nAfter.",
      from: "Deeper",
      text: "2. 2. Deeper\n\nAfter.",
    },
    {
      source: "1. Install\n2. Configure\n3. Deploy",
      from: "Configure",
      to: "Deploy",
      text: "2. Configure\n3. Deploy",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D",
      from: "B",
      to: "C",
      userMessage: true,
      text: "2. B\n7. C",
    },
    {
      source: "- Install\n- Configure\n- Deploy",
      from: "Configure",
      to: "Deploy",
      text: "- Configure\n- Deploy",
    },
  ])(
    "copies $text with the markers its list shows",
    async ({ source, from, to, userMessage, text }) => {
      setup();
      await using screen = await renderText(
        source,
        userMessage ? { extensions: USER_MESSAGE } : {},
      );
      const itemText = (shown: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent === shown)!;
      const end = to
        ? itemText(to)
        : [...screen.container.querySelectorAll("p")].at(-1)!.firstChild!;
      const range = document.createRange();
      range.setStart(itemText(from), 0);
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // Rich paste reads back as the same list.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(text);
    },
  );

  it.each([
    {
      source: "1. [ ] Install\n2. [x] Configure\n3. [ ] Test\n4. [x] Deploy",
      from: "Configure",
      to: "Deploy",
      text: "2. [x] Configure\n3. [ ] Test\n4. [x] Deploy",
      htmlText: "2. \\[x] Configure\n3. \\[ ] Test\n4. \\[x] Deploy",
    },
    {
      source:
        "1. First\n2. [x] Outer\n   1. [ ] Setup\n   2. [ ] Configure\n   3. [x] Deploy\n\nAfter.",
      from: "Configure",
      text: "2. 2. [ ] Configure\n   3. [x] Deploy\n\nAfter.",
      htmlText: "2. 2. \\[ ] Configure\n   3. \\[x] Deploy\n\nAfter.",
    },
  ])(
    "copies task items with the markers its list shows: $text",
    async ({ source, from, to, text, htmlText }) => {
      setup();
      await using screen = await renderText(source);
      const itemText = (label: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === label)!;
      const start = itemText(from);
      const end = to ? itemText(to) : screen.container.querySelector("p")!.firstChild!;
      const range = document.createRange();
      range.setStart(start, start.textContent!.indexOf(from));
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // Sanitized HTML holds each checkbox as text.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(htmlText);
    },
  );

  it.each([
    {
      source: "1. First\n2. Second\n\nAfter.",
      from: "First",
      skipFrom: true,
      text: "2. Second\n\nAfter.",
      items: 1,
    },
    {
      source: "Before.\n\n1. First\n2. Second",
      from: "Before.",
      to: "Second",
      skipTo: true,
      text: "Before.\n\n1. First",
      items: 1,
    },
    {
      source: "1. Outer\n   1. Inner\n   2. Deeper\n2. Next",
      from: "Inner",
      to: "Next",
      skipFrom: true,
      text: "1. 2. Deeper\n2. Next",
      items: 3,
    },
    {
      source: "1. Outer\n   1. Inner\n2. Next",
      from: "Inner",
      to: "Next",
      skipFrom: true,
      text: "2. Next",
      items: 1,
    },
  ])(
    "omits edge items outside the selection when copying with the markers its list shows: $text",
    async ({ source, from, to, skipFrom, skipTo, text, items }) => {
      setup();
      await using screen = await renderText(source);
      const textNode = (shown: string) => {
        const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent === shown) return node;
        }
        throw new Error(`Could not find text: ${shown}`);
      };
      const end = to ? textNode(to) : textNode("After.");
      const range = document.createRange();
      range.setStart(textNode(from), skipFrom ? from.length : 0);
      range.setEnd(end, skipTo ? 0 : end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
      expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
      expect(pasted.querySelectorAll("li")).toHaveLength(items);
    },
  );

  it("omits an end item whose selected edge sits inside its link", async () => {
    setup();
    await using screen = await renderText(
      "1. Install\n2. Configure\n3. Deploy\n4. [Verify](https://example.com/verify)",
    );
    const items = [...screen.container.querySelectorAll("li")];
    const start = items.find((item) => item.textContent === "Configure")!.firstChild!;
    const end = items.at(-1)!.querySelector("a > span")!.lastChild!;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toBe("2. Configure\n3. Deploy");
    const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
    expect(
      [...pasted.querySelectorAll('ol[start="2"] > li')].map((item) => item.textContent),
    ).toEqual(["Configure", "Deploy"]);
  });

  it.each([
    {
      label: "the full table",
      from: "Name",
      to: "20",
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      cells: 9,
    },
    {
      label: "cells in one row",
      from: "Alice",
      to: "Engineer",
      text: "| Alice | Engineer |\n| :--- | :---: |",
      cells: 2,
    },
    {
      label: "a row whose selection stops at the start of the next row",
      from: "Name",
      to: "Alice",
      skipTo: true,
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |",
      cells: 3,
    },
    {
      label: "one cell whose selection stops at the start of the next cell, as plain text",
      from: "Alice",
      to: "Engineer",
      skipTo: true,
      text: "Alice",
      cells: 0,
    },
    {
      label: "an empty cell the selection ends in",
      source: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      from: "Item",
      to: "",
      text: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      cells: 4,
    },
    {
      label: "cells from a middle column into the next row",
      from: "Engineer",
      to: "20",
      text: "|  | Engineer | 10 |\n| :--- | :---: | ---: |\n| Bob | Designer | 20 |",
      cells: 6,
    },
    {
      label: "cells from a middle column into the paragraph after the table",
      source:
        "| Key | Pair | Note |\n| --- | --- | --- |\n| A1 | B1 | C1 |\n| A2 | B2 | C2 |\n\nAfter",
      from: "B1",
      to: "After",
      text: "|  | B1 | C1 |\n| --- | --- | --- |\n| A2 | B2 | C2 |\n\nAfter",
      cells: 6,
    },
    {
      label: "cells from a nested table's second cell into the next outer row",
      source:
        "<table><tr><td><table><tr><td>I1</td><td>I2</td></tr></table></td><td>O1</td></tr><tr><td>O2</td><td>O3</td></tr></table>",
      from: "I2",
      to: "O3",
      text: "| \\| I2 \\| \\| --- \\| | O1 |\n| --- | --- |\n| O2 | O3 |",
      cells: 5,
    },
  ])(
    "copies $label from a rendered table",
    async ({
      source = "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      from,
      to,
      skipTo,
      text,
      cells,
    }) => {
      setup();
      await using screen = await renderText(source);
      const cellNode = (shown: string) => {
        const cell = [...screen.container.querySelectorAll("th, td, p")].find(
          (cell) => cell.textContent === shown,
        )!;
        return cell.firstChild ?? cell;
      };
      const end = cellNode(to);
      const range = document.createRange();
      range.setStart(cellNode(from), 0);
      range.setEnd(end, skipTo ? 0 : end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
      expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
      expect(pasted.querySelectorAll("table th, table td")).toHaveLength(cells);
    },
  );

  it("keeps a checkbox cell the selection ends at", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("th, td");
    const end = cells[3]!;
    const range = document.createRange();
    range.setStart(cells[0]!, 0);
    range.setEnd(end, end.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "| Task | Done |\n| --- | --- |\n| Alpha | [ ] |",
    );
  });

  it.each([
    ["<blockquote>Lead<ul><li>Item</li></ul></blockquote>", "> Lead\n>\n> - Item"],
    ["<blockquote>Lead<p>Details</p></blockquote>", "> Lead\n>\n> Details"],
    ["<blockquote>Lead<h3>Title</h3></blockquote>", "> Lead\n>\n> ### Title"],
  ])("copies compact raw HTML quote %s with each block on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(
      screen.container.querySelector("blockquote ul, blockquote p, blockquote h3"),
    ).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it("copies a compact raw HTML definition list with each term and definition on its own line", async () => {
    setup();
    await using screen = await renderText(
      "<dl><dt>Term</dt><dd>Meaning</dd><dt>Other</dt><dd>Second</dd></dl>",
    );
    expect(screen.container.querySelector("dl dt + dd")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "Term\n\nMeaning\n\nOther\n\nSecond",
    );
  });

  it.each([
    ["<ul><li>Intro<div>Block</div></li></ul>", "- Intro\n  Block"],
    ["<blockquote>Intro<div>Block</div></blockquote>", "> Intro\n>\n> Block"],
    ["<div>Intro<section>Block</section></div>", "Intro\n\nBlock"],
  ])("copies a compact raw HTML block after text in %s on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(screen.container.textContent).toContain("IntroBlock");
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it.each([
    [
      "> first quoted line\n>\n> second quoted line",
      "first",
      "second quoted line",
      "> first quoted line\n>\n> second quoted line",
    ],
    [
      "> - quoted item a\n> - quoted item b",
      "item a",
      "quoted item b",
      "> - item a\n> - quoted item b",
    ],
    [
      "> outer\n>\n> > inner one\n> >\n> > inner two",
      "inner one",
      "inner two",
      "> > inner one\n> >\n> > inner two",
    ],
    ["> first quoted line\n>\n> second quoted line", "quoted", "quoted", "quoted"],
    ["> [!NOTE]\n> - item a\n> - item b", "item a", "item b", "> [!NOTE]\n> - item a\n> - item b"],
    [
      "> [!NOTE]\n> first para\n>\n> second para",
      "first",
      "second para",
      "> [!NOTE]\n> first para\n>\n> second para",
    ],
    [
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
      "inner one",
      "two",
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
    ],
    ["> - outer\n>   - child a\n>   - child b", "child a", "child b", "> - child a\n> - child b"],
    [
      "> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> [!NOTE]\n> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> [!NOTE]\n> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> - item\n>\n>   | k | v |\n>   | - | - |\n>   | r1a | r1b |\n>   | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    ["> | k | v |\n> | - | - |\n> | **bold** tail | x |", "bold", "tail", "**bold** tail"],
    [
      "> 1. outer\n>    1. child a\n>    2. child b\n>    3. child c",
      "child b",
      "child c",
      "> 2. child b\n> 3. child c",
    ],
    [
      "> - outer\n>   - child a\n>   - child b",
      "outer",
      "child b",
      "> outer\n> - child a\n> - child b",
    ],
  ])("keeps the quote when copying %j from %j to %j", async (source, from, to, copy) => {
    setup();
    await using screen = await renderText(source);
    const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const start = texts.find((text) => text.data.includes(from))!;
    const end = texts.find((text) => text.data.includes(to))!;
    const range = document.createRange();
    range.setStart(start, start.data.indexOf(from));
    range.setEnd(end, end.data.indexOf(to) + to.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toBe(copy);
    const html = new DOMParser().parseFromString(payload?.html ?? "", "text/html");
    expect(html.querySelectorAll("li:not(ul > li, ol > li)")).toHaveLength(0);
  });

  it("keeps a checkbox cell the selection ends at", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("th, td");
    const end = cells[3]!;
    const range = document.createRange();
    range.setStart(cells[0]!, 0);
    range.setEnd(end, end.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "| Task | Done |\n| --- | --- |\n| Alpha | [ ] |",
    );
  });

  it("copies a checkbox cell selected by itself as its marker", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("td");
    const copied = (cell: Element) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return chatMarkdownClipboardPayload(selection)?.text;
    };

    expect([copied(cells[1]!), copied(cells[3]!)]).toEqual(["[ ]", "[x]"]);
  });
});

describe("ChatMarkdown file chip tooltips", () => {
  it("stays open while the pointer selects the path, then closes when it leaves", async () => {
    setup();
    await using screen = await renderText("[notes](/tmp/project/docs/notes.md)");
    await userEvent.hover(screen.container.querySelector("a")!);
    const path = page.getByText("/tmp/project/docs/notes.md");
    await expect.element(path).toBeVisible();

    // Forced so the pointer lands on the popup even when it ignores pointer events.
    await userEvent.tripleClick(path, { force: true });
    expect(window.getSelection()?.toString().trim()).toBe("/tmp/project/docs/notes.md");
    await expect.element(path).toBeVisible();

    await commands.resetPointer();
    await expect.element(path).not.toBeInTheDocument();
  });

  it("wraps a long path so its file name stays inside the tooltip", async () => {
    setup();
    const path =
      "/tmp/project/packages/client-runtime/src/state/generated/environment-connection-handshake-retry-policy-fixtures.ts";
    await using screen = await renderText(`See [the fixtures](${path}).`);

    await userEvent.hover(screen.container.querySelector("a")!);
    const tooltip = page.getByText(path);
    await expect.element(tooltip).toBeVisible();

    const popup = tooltip.element().closest("[data-side]")!;
    const pathEnd = document.createRange();
    pathEnd.selectNodeContents(tooltip.element());
    expect(pathEnd.getBoundingClientRect().right).toBeLessThanOrEqual(
      popup.getBoundingClientRect().right,
    );
  });
});

describe("ChatMarkdown editor deep links", () => {
  const hrefs = (container: HTMLElement) =>
    [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

  it("keeps local editor file links", async () => {
    setup();
    await using screen = await renderText(
      "[file.md line 3](cursor://file/Users/me/repo/file.md:3) and [same](vscode://file/Users/me/repo/file.md:3:7)",
    );
    expect(hrefs(screen.container)).toEqual([
      "cursor://file/Users/me/repo/file.md:3",
      "vscode://file/Users/me/repo/file.md:3:7",
    ]);
  });

  it("still drops other editor links and unknown schemes", async () => {
    setup();
    await using screen = await renderText(
      "[prompt](cursor://anysphere.cursor-deeplink/prompt?text=hi) [user](cursor://me@file/Users/me/file.md) [unknown](foo://file/Users/me/file.md)",
    );
    expect(screen.container.innerHTML).not.toContain("://");
    expect(hrefs(screen.container).filter(Boolean)).toEqual([]);
  });
});

describe("ChatMarkdown Windows file links", () => {
  const environmentId = EnvironmentId.make("env-windows");
  const renderWindows = (text: string, parseRawHtml: boolean) =>
    renderText(text, {
      cwd: "C:/Users/shawn/project",
      environmentId,
      lineBreaks: !parseRawHtml,
      parseRawHtml,
    });
  const fileHrefs = (container: HTMLElement) =>
    [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
      chip.getAttribute("href"),
    );

  it("still rejects unsafe schemes", async () => {
    setup();
    for (const parseRawHtml of [true, false]) {
      await using screen = await renderWindows(
        "[unsafe](javascript:alert(1)) and [unknown](d:alert(1))",
        parseRawHtml,
      );
      const { container } = screen;
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.innerHTML).not.toContain("d:alert");
      expect(fileHrefs(container)).toEqual([]);
    }
  });

  it("links backslash and bare file names with a line as file chips", async () => {
    setup();
    for (const parseRawHtml of [true, false]) {
      await using screen = await renderWindows(
        String.raw`[a.ts](src\a.ts:3) and [b.ts](b.ts:7)`,
        parseRawHtml,
      );
      const { container } = screen;
      await vi.waitFor(() =>
        expect(fileHrefs(container)).toEqual([
          String.raw`C:/Users/shawn/project\src\a.ts:3`,
          String.raw`C:\Users\shawn\project\b.ts:7`,
        ]),
      );
    }
  });
});

describe("ChatMarkdown host media", () => {
  it("explains a host video the connection cannot read instead of offering a retry", async () => {
    setup();
    await using screen = await renderText("![Demo](/tmp/demo.mp4)", {
      threadRef: {
        environmentId: EnvironmentId.make(deniedEnvironmentId),
        threadId: ThreadId.make("thread"),
      },
    });
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(MISSING_FILE_ACCESS_MESSAGE),
    );
    expect(screen.container.textContent).not.toContain("Retry video");
  });
});

describe("ChatMarkdown inline code paths of another OS", () => {
  const windowsPath = String.raw`C:\Users\alice\Downloads\report.pdf`;
  const posixPath = "/home/alice/notes/plan.md";

  it.each([
    // A Linux host cannot reach `C:\…`; the reply names a file on another machine.
    { host: "host-linux", chips: [posixPath] },
    // Windows reads root paths on its current drive.
    { host: "host-windows", chips: [windowsPath, posixPath] },
    // Older servers do not say, so their chips stay.
    { host: "host-older", chips: [windowsPath, posixPath] },
  ])("links on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See \`${windowsPath}\` and \`${posixPath}\`.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as code.
    if (!chips.includes(windowsPath)) {
      expect(container.querySelector("code")?.textContent).toBe(windowsPath);
    }
  });

  // Prose drive paths link as a Markdown link to them does, through a file URL.
  const windowsUrlPath = windowsPath.replaceAll("\\", "/");

  it.each([
    { host: "host-linux", chips: [posixPath] },
    { host: "host-windows", chips: [windowsUrlPath, posixPath] },
    { host: "host-older", chips: [windowsUrlPath, posixPath] },
  ])("links prose paths on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See ${windowsPath} and ${posixPath}.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as written.
    if (!chips.includes(windowsUrlPath)) {
      expect(container.textContent).toContain(`See ${windowsPath} and`);
    }
  });

  it.each([
    // Unlinked `C:\…` code does not make a chip with the same name show its folder.
    { host: "host-linux", labels: ["app.ts"] },
    { host: "host-windows", labels: ["app.ts · ci/src", "app.ts · project/src"] },
    { host: "host-older", labels: ["app.ts · ci/src", "app.ts · project/src"] },
  ])("names chips on $host: $labels", async ({ host, labels }) => {
    setup();
    await using screen = await renderText("See `C:\\ci\\src\\app.ts` and `src/app.ts`.", {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    await vi.waitFor(() =>
      expect(
        [...screen.container.querySelectorAll(".chat-markdown-file-link")].map(
          (chip) => chip.textContent,
        ),
      ).toEqual(labels),
    );
  });
});

describe("ChatMarkdown copy of file link labels", () => {
  it.each([
    "file:///C:/work/[id]/page.tsx",
    String.raw`file:///C:\work\app\page.tsx`,
    "file:///home/me/[id]/page.tsx",
  ])("copies the label as shown: %s", async (url) => {
    setup();
    await using screen = await renderText(`See <${url}> here`, {
      className: "user-message-markdown",
      lineBreaks: true,
      parseRawHtml: false,
      extensions: { userMessage: true, leadingWhitespace: true },
    });
    const copy = screen.container
      .querySelector("[data-markdown-copy]")
      ?.getAttribute("data-markdown-copy");
    const link = markdownTree(copy ?? "", { singleTilde: false }).children[0];
    const label = (node: unknown): string => {
      const n = node as { value?: string; children?: unknown[] };
      return n.value ?? (n.children ?? []).map(label).join("");
    };
    expect(label(link)).toBe(url);
  });
});

describe("ChatMarkdown copy of line breaks", () => {
  it.each([
    { text: "first line\nsecond line", user: true },
    { text: "first line  \nsecond line", user: false },
    { text: "first line\\\nsecond line", user: false },
  ])("copies each line break once: $text", async ({ text, user }) => {
    setup();
    await using screen = await renderText(
      text,
      user
        ? {
            className: "user-message-markdown",
            lineBreaks: true,
            parseRawHtml: false,
            extensions: { userMessage: true, leadingWhitespace: true },
          }
        : undefined,
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("first line\nsecond line");
  });
});

it("offers the integrated browser once the server reports that it runs one", async () => {
  setup();
  const environmentId = EnvironmentId.make("server-browser");
  using _config = {
    [Symbol.dispose]: () => appAtomRegistry.set(serverBrowserHost, new Map()),
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ChatMarkdown
        cwd="/tmp/project"
        text="[Report](/tmp/project/report.html)"
        threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
      />
    </AppAtomRegistryProvider>,
  );
  const chip = screen.getByText("Report");
  const openInBrowser = page.getByText("Open in integrated browser");
  await userEvent.click(chip, { button: "right" });
  await expect.element(page.getByText("Copy full path")).toBeVisible();
  await expect.element(openInBrowser).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await act(() =>
    appAtomRegistry.set(
      serverBrowserHost,
      new Map([[environmentId, { environment: { capabilities: { serverBrowser: true } } }]]),
    ),
  );
  await userEvent.click(chip, { button: "right" });
  await expect.element(openInBrowser).toBeVisible();
});

describe("ChatMarkdown copy of a triple-clicked paragraph", () => {
  it.each([
    "## Next steps",
    "> [!NOTE]\n> Check the logs.",
    "<details><summary>More</summary>\n\nHidden body\n\n</details>",
  ])("leaves out the block after it: %s", async (block) => {
    setup();
    await using screen = await renderText(`Intro words here\n\n${block}`);
    const paragraph = screen.container.querySelector("p")!;
    window.getSelection()?.removeAllRanges();
    await userEvent.tripleClick(paragraph, { position: { x: 5, y: 5 } });

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toBe("Intro words here");
  });
});

describe("ChatMarkdown copy of a details block", () => {
  it("keeps raised and lowered numbers in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Rate 10<sup>6</sup> of H<sub>2</sub>O</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Rate 10⁶ of H₂O</summary>",
    );
  });

  it("keeps the line break in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Build logs<br>12 files changed</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Build logs<br>12 files changed</summary>",
    );
  });

  it("keeps its summary when a table holding it is copied as CSV, HTML or for chat", async () => {
    setup();
    await using screen = await renderText(
      "<table><tr><th>Step</th><th>Output</th></tr><tr><td>Build</td><td><details><summary>Logs</summary>\n\nHidden body\n\n</details></td></tr></table>",
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Step,Output\nBuild,Logs");
    expect(serializeTableElementForChat(table).text).toContain("Build  Logs");
    expect(serializeTableElementToHtml(table)).toContain(">Logs</td>");
  });

  it("keeps the numbers of an ordered list when a table holding it is copied", async () => {
    setup();
    await using screen = await renderText(
      '<table><tr><th>Steps</th></tr><tr><td><ol start="3"><li>Install</li><li><input type="checkbox">Verify</li><li><p>Run</p><ol><li>Check</li></ol></li></ol></td></tr></table>',
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Steps\n3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementForChat(table).text).toContain("3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementToHtml(table)).toContain(
      ">3. Install<br>[ ]Verify<br>5. Run<br>Check</td>",
    );
  });

  it.each([false, true])("keeps its summary in the rich text copy (open: %s)", async (open) => {
    setup();
    await using screen = await renderText(
      "Before\n\n<details><summary>Build logs</summary>\n\nHidden body\n\n</details>\n\nAfter",
    );
    if (open) {
      await userEvent.click(screen.getByRole("button", { name: "Build logs" }));
      await expect.element(screen.getByText("Hidden body")).toBeVisible();
    }
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    const html = chatMarkdownClipboardPayload(window.getSelection()!)?.html ?? "";
    const pasted = document.createElement("div");
    pasted.innerHTML = html;
    expect(pasted.textContent?.replace(/\s+/g, " ").trim()).toBe(
      open ? "Before Build logs Hidden body After" : "Before Build logs After",
    );
  });
});

describe("footnotes in a reply", () => {
  const text =
    "Release notes are out.[^1] See the plan.[^plan]\n\nMore notes.\n\n[^1]: Footnotes live here.\n[^plan]: Plan notes.\n";
  const reply = (body: string, isStreaming: boolean) => (
    <div data-timeline-row-id="row">
      <div data-thread-find-text>
        <ChatMarkdown
          cwd="/tmp/project"
          text={body}
          streamingId="reply"
          isStreaming={isStreaming}
        />
      </div>
    </div>
  );

  it("numbers them once after streaming, as a reply opened whole", async () => {
    await using streamed = await render(reply("", true));
    for (let end = 7; end < text.length; end += 7) {
      await streamed.rerender(reply(text.slice(0, end), true));
    }
    await streamed.rerender(reply(text, true));
    await streamed.rerender(reply(text, false));
    await using whole = await render(reply(text, false));

    const shown = (container: HTMLElement) => ({
      refs: [...container.querySelectorAll("a[data-footnote-ref]")].map((ref) => ref.textContent),
      sections: [...container.querySelectorAll("section[data-footnotes] li")].map((note) =>
        note.textContent?.trim(),
      ),
    });
    expect(shown(streamed.container)).toEqual(shown(whole.container));
    expect(shown(streamed.container).refs).toEqual(["1", "2"]);
    expect(shown(streamed.container).sections).toHaveLength(2);
  });

  it("is found and quoted as shown, without the hidden heading", async () => {
    await using screen = await render(reply(text, false));
    const segments = searchableMessageSegments({ role: "assistant", text, streaming: false })!;
    for (const query of ["notes", "Footnotes", "plan", "here"]) {
      const indexed = segments.reduce(
        (total, segment) => total + countThreadSearchOccurrences(segment, query),
        0,
      );
      expect(indexed, query).toBeGreaterThan(0);
      expect(collectThreadFindRanges(screen.container, query), query).toHaveLength(indexed);
    }

    const root = screen.container.querySelector<HTMLElement>("[data-thread-find-text]")!;
    const quoted = resolveAssistantCitationRange(root, {
      text: "Footnotes live here.",
      start: 0,
      end: 20,
      prefix: "",
      suffix: "",
    });
    expect(quoted?.toString()).toBe("Footnotes live here.");
    expect(captureAssistantMessageOpening(root, "")?.text).not.toContain("Footnotes\n");
  });
});

describe("file links with dollar signs while math is on", () => {
  const text =
    "It costs $5 and [$org-$repo.ts](/r/$org-$repo.ts), or [x$y.md](/r/x$y.md) at $6.\n\nSee [$a/$b.ts][r].\n\n[r]: /r/$a/$b.ts\n";

  it("shows, finds and copies them as links", async () => {
    settingsOverrides.mathRenderingEnabled = true;
    await using screen = await render(
      <div data-timeline-row-id="row">
        <div data-thread-find-text>
          <ChatMarkdown cwd="/tmp/project" text={text} />
        </div>
      </div>,
    );
    expect(screen.container.querySelector("[data-markdown-math]")).toBeNull();

    const segments = searchableMessageSegments({ role: "assistant", text, streaming: false })!;
    for (const query of ["costs $5", "$repo.ts", "x$y.md", "at $6", "$b.ts"]) {
      const indexed = segments.reduce(
        (total, segment) => total + countThreadSearchOccurrences(segment, query),
        0,
      );
      expect(indexed, query).toBeGreaterThan(0);
      expect(collectThreadFindRanges(screen.container, query), query).toHaveLength(indexed);
    }

    const range = document.createRange();
    range.selectNodeContents(screen.container.querySelector("p")!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = chatMarkdownClipboardPayload(selection)!.text;
    expect(copied).toContain("](/r/$org-$repo.ts)");
    expect(copied).toContain("](/r/x$y.md)");
  });
});

it("counts the matches in and around formulas that the server counts", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const cases: ReadonlyArray<readonly [text: string, ...queries: string[]]> = [
    ["The energy $E = mc^2$ holds, and mc is not E.", "mc", "energy $E", "E"],
    ["Then\n\n$$\n\\frac{a_1}{b_1} + c\n$$\n\nand a_1.", "frac", "a_1", "c"],
    ["Sum \\(x_i + *y* + x_i\\) and \\[z_i\\].", "x_i", "y", "z_i"],
    ["Entity $a &lt; b$ and $a < b$.", "a < b", "&lt;"],
    ["| f | g |\n| - | - |\n| $x_1$ | $x_2$ |", "x_", "x_2"],
    ["```math\nq^2 + q\n```", "q"],
    ["Line one $u$\nline two $u + v$", "u", "line"],
    ["-       $w_1$ first\n-       $w_2$ second", "w_", "first"],
  ];
  for (const [text, ...queries] of cases) {
    await using screen = await render(
      <div data-timeline-row-id="row">
        <div data-thread-find-text>
          <MarkdownFindContext value>
            <ChatMarkdown cwd="/tmp/project" text={text} />
          </MarkdownFindContext>
        </div>
      </div>,
    );
    expect(screen.container.querySelector("[data-markdown-math]"), text).not.toBeNull();
    const segments = searchableMessageSegments({ role: "assistant", text, streaming: false })!;
    for (const query of queries) {
      const indexed = segments.reduce(
        (total, segment) => total + countThreadSearchOccurrences(segment, query),
        0,
      );
      expect(collectThreadFindRanges(screen.container, query), `${query} in ${text}`).toHaveLength(
        indexed,
      );
    }
  }
});

it("colors every code block of a long reply while it streams and after it finishes", async () => {
  setup();
  await getSyntaxHighlighterPromise("ts");
  // One WebAssembly memory per block ran the tab out of address space at about 125 blocks.
  const text = Array.from(
    { length: 130 },
    (_, index) => `Step ${index}\n\n\`\`\`ts\nconst step = "${index}";\n\`\`\`\n\n`,
  ).join("");
  const uncolored = (container: HTMLElement) =>
    [...container.querySelectorAll(".chat-markdown-shiki")].filter(
      (block) =>
        new Set(
          [...block.querySelectorAll<HTMLElement>("span[style]")].map((token) => token.style.color),
        ).size < 2,
    ).length;
  const reply = (shown: string, isStreaming: boolean) => (
    <ChatMarkdown
      cwd="/tmp/project"
      text={shown}
      isStreaming={isStreaming}
      streamingId="many-code-blocks"
    />
  );
  const NativeInstance = WebAssembly.Instance;
  let instances = 0;
  using _instance = stubGlobal("WebAssembly", {
    __proto__: WebAssembly,
    Instance: function (module: WebAssembly.Module, imports?: WebAssembly.Imports) {
      instances += 1;
      return new NativeInstance(module, imports);
    },
  });

  await using screen = await render(reply(text.slice(0, -6), true));
  await expect
    .poll(() => screen.container.querySelectorAll(".chat-markdown-shiki").length)
    .toBe(130);
  expect(uncolored(screen.container)).toBe(0);
  await screen.rerender(reply(text, false));
  expect(uncolored(screen.container)).toBe(0);
  expect(instances).toBeLessThanOrEqual(16);
});
