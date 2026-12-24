import {
  type BrowserLinkTarget,
  DEFAULT_BROWSER_LINK_TARGET,
  type EnvironmentPreviewOpenTarget,
  type PreviewError,
  type ThreadId,
} from "@t3tools/contracts";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";

const THREAD_TAB_LIMIT = 5;
// A command can name any thread, so this keeps half of the server's 32 tabs for agents.
const TOTAL_TAB_LIMIT = 16;

export class ThreadBrowser extends Context.Service<
  ThreadBrowser,
  {
    /**
     * Shows `url` in the thread's browser without waiting for the page (`"app"`), unless terminals
     * hold too many tabs (`"limit"`) or this desktop app opens links on the host (`"system"`).
     * The thread need not be stored yet: drafts have terminals too.
     */
    readonly open: (input: {
      readonly threadId: ThreadId;
      readonly url: string;
    }) => Effect.Effect<EnvironmentPreviewOpenTarget, PreviewError>;
  }
>()("t3/preview/ThreadBrowser") {}

const make = Effect.gen(function* () {
  const previews = yield* PreviewManager.PreviewManager;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Other servers have no "Open links in" setting, and their users may be on any device.
  const linkTarget =
    config.mode === "desktop"
      ? fs.readFileString(path.join(config.stateDir, CLIENT_SETTINGS_FILE_NAME)).pipe(
          Effect.flatMap(decodeClientSettingsJson),
          Effect.map((settings) => settings.browserLinkTarget),
          Effect.orElseSucceed(() => DEFAULT_BROWSER_LINK_TARGET),
        )
      : Effect.succeed<BrowserLinkTarget>("app");

  const lock = yield* Semaphore.make(1);
  let openedTabs: ReadonlyArray<{ readonly threadId: ThreadId; readonly tabId: string }> = [];

  const openTab = Effect.fn("ThreadBrowser.openTab")(function* (input: {
    readonly threadId: ThreadId;
    readonly url: string;
  }) {
    const { sessions } = yield* previews.list({ threadId: input.threadId });
    // The request schema admits only URLs this can normalize.
    const url = normalizePreviewUrl(input.url);
    // An agent's tab has its own cookies, and a failed one would only show the old error.
    const shown = sessions.find(
      ({ runtime, automationOwner, navStatus }) =>
        runtime === "server" &&
        automationOwner === undefined &&
        (navStatus._tag === "Loading" || navStatus._tag === "Success") &&
        navStatus.url === url,
    );
    if (shown !== undefined) {
      yield* previews.requestReveal({
        threadId: input.threadId,
        tabId: shown.tabId,
        force: true,
      });
      return "app" as const;
    }
    const live = yield* Effect.forEach(
      new Set(openedTabs.map(({ threadId }) => threadId)),
      (threadId) => previews.list({ threadId }),
    );
    const liveTabIds = new Set(live.flatMap((list) => list.sessions.map(({ tabId }) => tabId)));
    openedTabs = openedTabs.filter(({ tabId }) => liveTabIds.has(tabId));
    if (
      openedTabs.length >= TOTAL_TAB_LIMIT ||
      openedTabs.filter(({ threadId }) => threadId === input.threadId).length >= THREAD_TAB_LIMIT
    ) {
      return "limit" as const;
    }
    // A server tab with no automation owner: every client can show it, and no agent holds it.
    const { tabId } = yield* previews.open({
      threadId: input.threadId,
      url: input.url,
      runtime: "server",
      reveal: true,
    });
    openedTabs = [...openedTabs, { threadId: input.threadId, tabId }];
    return "app" as const;
  });

  const open: ThreadBrowser["Service"]["open"] = Effect.fn("ThreadBrowser.open")(function* (input) {
    const target = yield* linkTarget;
    return target === "system" ? target : yield* lock.withPermits(1)(openTab(input));
  });

  return ThreadBrowser.of({ open });
});

export const layer = Layer.effect(ThreadBrowser, make);
