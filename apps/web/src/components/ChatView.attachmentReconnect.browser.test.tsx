import { RegistryContext } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AssetAttachmentNotFoundError,
  type AssetResource,
  ChatAttachmentId,
  EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { useLayoutEffect } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useAssetUrls } from "~/assets/assetUrls";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  restoreConnection,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

type AttachmentAssetResource = Extract<AssetResource, { readonly _tag: "attachment" }>;

const svg = (id: string, mint: number) =>
  `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='300' height='200'/>#${id}-${mint}`;
const BROKEN = "data:image/png,cut-off";

/** Opens a thread whose one message carries `names`; every mint answers with the next URL. */
async function openThreadWithImages(
  names: ReadonlyArray<string>,
  url: (id: string, mint: number) => string,
  isGone: (mint: number) => boolean = () => false,
) {
  const thread = threadWithHistory(`images-${names.join("-")}`, 1);
  const [question, ...rest] = thread.items;
  if (question?.type !== "user_message") throw new Error("Expected the user's message first");
  const environment = installFakeEnvironment([
    {
      ...thread,
      items: [
        {
          ...question,
          attachments: names.map((name) => ({
            type: "image" as const,
            id: ChatAttachmentId.make(name),
            name: `${name}.png`,
            mimeType: "image/png",
            sizeBytes: 1,
          })),
        },
        ...rest,
      ],
    },
  ]);
  const mints = new Map<string, number>();
  const assets = answerRpc(
    WS_METHODS.assetsCreateUrl,
    ({ resource }: { resource: AttachmentAssetResource }) =>
      Effect.suspend(() => {
        const id = resource.attachmentId;
        const mint = (mints.get(id) ?? 0) + 1;
        mints.set(id, mint);
        return isGone(mint)
          ? Effect.fail(new AssetAttachmentNotFoundError({ resource }))
          : Effect.succeed({ relativeUrl: url(id, mint), expiresAt: 4_102_444_800_000 });
      }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    image: (name: string) => page.getByRole("img", { name: `${name}.png`, exact: true }),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      assets[Symbol.dispose]();
      environment[Symbol.dispose]();
    },
  };
}

const connectionPhase = () =>
  appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(ENVIRONMENT_ID));

async function disconnect(options?: { readonly blocked: boolean }) {
  onTestFinished(reconnect);
  await dropConnection(options);
}

async function reconnect() {
  await restoreConnection();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
}

it.each([
  { drop: "is lost", blocked: false },
  // The app gives up, which fails every query instead of leaving it waiting.
  { drop: "is lost and refused", blocked: true },
])("keeps a message's images on screen while the connection $drop", async ({ blocked }) => {
  // Names differ per case, since minted URLs outlive the app.
  const names = blocked ? ["refused-a", "refused-b"] : ["lost-a", "lost-b"];
  await using app = await openThreadWithImages(names, svg);
  const images = names.map(app.image);
  const shown = () => images.map((image) => image.query()?.getAttribute("src"));
  await vi.waitFor(() => expect(shown()).toEqual(names.map((name) => svg(name, 1))), 5_000);
  const elements = images.map((image) => image.element());
  const removed: Array<Node> = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) removed.push(...record.removedNodes);
  });
  onTestFinished(() => observer.disconnect());
  observer.observe(document.body, { childList: true, subtree: true });

  await disconnect({ blocked });
  await vi.waitFor(() => expect(connectionPhase()).toBe(blocked ? "error" : "reconnecting"), 5_000);

  await reconnect();
  await vi.waitFor(() => expect(shown()).toEqual(names.map((name) => svg(name, 2))), 5_000);
  expect(images.map((image) => image.element())).toEqual(elements);
  expect(removed.some((node) => elements.some((element) => node.contains(element)))).toBe(false);
});

it("gives each image its own URL when a list changes while the connection is down", async () => {
  await using app = await openThreadWithImages(["one", "two"], svg);
  await vi.waitFor(() => expect(app.image("two").query()).not.toBeNull(), 5_000);
  await disconnect();
  await vi.waitFor(() => expect(connectionPhase()).toBe("reconnecting"), 5_000);

  const lists: Array<ReadonlyArray<string | null>> = [];
  function Urls(props: { readonly environment: EnvironmentId; readonly names: string[] }) {
    const urls = useAssetUrls(
      props.environment,
      props.names.map((attachmentId) => ({ _tag: "attachment", attachmentId })),
    );
    useLayoutEffect(() => void lists.push(urls));
    return null;
  }
  const list = (names: string[], environment = ENVIRONMENT_ID) => (
    <RegistryContext value={appAtomRegistry}>
      <Urls environment={environment} names={names} />
    </RegistryContext>
  );
  await using screen = await render(list(["one", "two"]));
  expect(lists.at(-1)).toEqual([svg("one", 1), svg("two", 1)]);
  await screen.rerender(list(["two", "unseen", "one"]));
  expect(lists.at(-1)).toEqual([svg("two", 1), null, svg("one", 1)]);
  await screen.rerender(list(["one", "two"], EnvironmentId.make("another")));
  expect(lists.at(-1)).toEqual([null, null]);
});

it("shows an image's name once the host says the file is gone", async () => {
  await using app = await openThreadWithImages(["deleted"], svg, (mint) => mint > 1);
  const image = app.image("deleted");
  await vi.waitFor(() => expect(image.query()).not.toBeNull(), 5_000);
  await disconnect();
  await reconnect();
  await vi.waitFor(() => expect(image.query()).toBeNull(), 5_000);
  await expect.element(page.getByText("deleted.png")).toBeVisible();
});

it.each([{ names: ["lone"] }, { names: ["left", "right"] }])(
  "loads an image again after the connection that cut it off comes back ($names)",
  async ({ names }) => {
    await using app = await openThreadWithImages(names, (id, mint) =>
      mint === 1 ? BROKEN : svg(id, mint),
    );
    const image = app.image(names[0]!);
    await expect.element(image).toHaveAttribute("src", BROKEN);
    await vi.waitFor(() =>
      expect(image.element()).toMatchObject({ complete: true, naturalWidth: 0 }),
    );

    await disconnect();
    await vi.waitFor(() => expect(connectionPhase()).not.toBe("connected"));
    await reconnect();
    await vi.waitFor(() => expect(image.element()).toMatchObject({ naturalWidth: 300 }), 5_000);
  },
);
