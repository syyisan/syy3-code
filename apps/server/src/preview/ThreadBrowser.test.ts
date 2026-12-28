import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { CLIENT_SETTINGS_FILE_NAME } from "@t3tools/shared/clientSettingsFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";
import * as ThreadBrowser from "./ThreadBrowser.ts";

const layerFor = (mode: ServerConfig.RuntimeMode) =>
  ThreadBrowser.layer.pipe(
    Layer.provideMerge(PreviewManager.layer),
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        ServerConfig.ServerConfig.useSync((config) => ({ ...config, mode })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-browser-" })),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect.each([
  { label: "a standalone server", mode: "web", settings: undefined, target: "app" },
  { label: "the desktop app by default", mode: "desktop", settings: undefined, target: "system" },
  {
    label: "the desktop app set to open links in the app",
    mode: "desktop",
    settings: { settings: { browserLinkTarget: "app" } },
    target: "app",
  },
] as const)("opens a shown server tab no agent controls for $label", ({ mode, settings, target }) =>
  Effect.gen(function* () {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    const previews = yield* PreviewManager.PreviewManager;
    const config = yield* ServerConfig.ServerConfig;
    const url = "https://github.com/login/device";
    if (settings !== undefined) {
      yield* FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(
          `${config.stateDir}/${CLIENT_SETTINGS_FILE_NAME}`,
          JSON.stringify(settings),
        ),
      );
    }

    expect(yield* threadBrowser.open({ threadId: ThreadId.make("thread-1"), url })).toBe(target);
    const { sessions } = yield* previews.list({ threadId: ThreadId.make("thread-1") });
    if (target === "system") return expect(sessions).toEqual([]);
    expect(sessions).toHaveLength(1);
    // An automation owner would show the tab as held by an agent and isolate its cookies.
    expect(sessions[0]).not.toHaveProperty("automationOwner");
    expect(sessions[0]).toMatchObject({ runtime: "server", reveal: true });
    expect(sessions[0]?.navStatus).toMatchObject({ _tag: "Loading", url });
  }).pipe(Effect.provide(layerFor(mode))),
);

it.effect("shows the tab a thread already has on the URL, and opens anew past an agent's", () =>
  Effect.gen(function* () {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    const previews = yield* PreviewManager.PreviewManager;
    const threadId = ThreadId.make("thread-1");
    const url = "http://localhost:5173";
    const agentTab = yield* previews.open({
      threadId,
      url,
      runtime: "server",
      automationOwner: "agent",
    });
    // Run together: a command that opens in a loop does not wait for the previous page.
    yield* Effect.forEach(
      [url, url, `${url}/`],
      (each) => threadBrowser.open({ threadId, url: each }),
      {
        concurrency: "unbounded",
      },
    );
    const { sessions } = yield* previews.list({ threadId });
    expect(sessions).toHaveLength(2);
    const tab = sessions.find(({ tabId }) => tabId !== agentTab.tabId);
    expect(tab?.revealRequest).toMatchObject({ force: true });

    yield* previews.reportStatus({
      threadId,
      tabId: tab!.tabId,
      navStatus: {
        _tag: "LoadFailed",
        url: `${url}/`,
        title: "",
        code: -102,
        description: "refused",
      },
      canGoBack: false,
      canGoForward: false,
      serverControlled: true,
    });
    yield* threadBrowser.open({ threadId, url });
    expect((yield* previews.list({ threadId })).sessions).toHaveLength(3);
  }).pipe(Effect.provide(layerFor("web"))),
);

it.effect("limits the tabs terminals open per thread and in total, until one closes", () =>
  Effect.gen(function* () {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    const previews = yield* PreviewManager.PreviewManager;
    const open = (thread: number, page: number) =>
      threadBrowser.open({
        threadId: ThreadId.make(`thread-${thread}`),
        url: `https://example.com/${page}`,
      });
    const threadId = ThreadId.make("thread-1");
    // Tabs the user opened do not count.
    yield* previews.open({ threadId, url: "https://example.com/user", runtime: "server" });
    const first = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (page) => open(1, page));
    expect(first).toEqual(["app", "app", "app", "app", "app", "limit"]);
    expect((yield* previews.list({ threadId })).sessions).toHaveLength(6);
    // A page that is already open still comes to the front.
    expect(yield* open(1, 1)).toBe("app");

    const { sessions } = yield* previews.list({ threadId });
    const opened = sessions.find(
      ({ navStatus }) => navStatus._tag === "Loading" && navStatus.url === "https://example.com/2",
    );
    yield* previews.close({ threadId, tabId: opened!.tabId });
    expect(yield* open(1, 6)).toBe("app");

    const others = yield* Effect.forEach(
      Array.from({ length: 12 }, (_, index) => index),
      (index) => open(index + 2, 1),
    );
    expect(others.filter((target) => target === "app")).toHaveLength(11);
    expect(others.at(-1)).toBe("limit");
  }).pipe(Effect.provide(layerFor("web"))),
);
