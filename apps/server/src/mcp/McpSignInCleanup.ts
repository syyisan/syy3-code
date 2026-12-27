// A sign-in belongs to a configured server: its scope, name, address and client. Whatever removes,
// renames or changes one (one patch, a full save, a hand-edited file, a deleted project), T3
// forgets the sign-in then.
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSettings from "../serverSettings.ts";
import {
  allConfiguredMcpServers,
  type ConfiguredMcpServer,
  expandMcpServers,
  mcpServerUrl,
  signInIdentity,
} from "./configuredMcpServers.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";

const httpServers = (settings: ServerSettingsValue) =>
  new Map(
    allConfiguredMcpServers(settings).flatMap((server): Array<[string, ConfiguredMcpServer]> =>
      mcpServerUrl(server) === undefined ? [] : [[signInIdentity(server), server]],
    ),
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const gateway = yield* McpGateway.McpGateway;
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    /** Whether settings have the server again, or have it under another spelling of its address. */
    const configuredNow = Effect.fn("McpSignInCleanup.configuredNow")(
      function* (server: ConfiguredMcpServer) {
        const same = allConfiguredMcpServers(yield* settings.getSettings).filter(
          ({ name, projectId }) => name === server.name && projectId === server.projectId,
        );
        return (yield* expandMcpServers(same)).some(
          (other) => other !== undefined && signInIdentity(other) === signInIdentity(server),
        );
      },
      // Unread settings say nothing about the server, so its sign-in stays.
      Effect.orElseSucceed(() => true),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const forget = Effect.fn("McpSignInCleanup.forget")(function* (
      configured: ConfiguredMcpServer,
    ) {
      const [server] = yield* expandMcpServers([configured]);
      if (server === undefined) {
        // Without its variables the address, and so the sign-in, can't be told.
        return yield* Effect.logWarning("mcp-sign-in.cleanup-skipped", { server: configured.name });
      }
      // Changes are handled a while after they are made, so this asks what holds now: a server put
      // back and signed in to meanwhile keeps that sign-in.
      let kept = false;
      yield* oauth.signOut(
        server,
        configuredNow(server).pipe(Effect.tap((now) => Effect.sync(() => (kept = now)))),
      );
      if (!kept) yield* gateway.serverChanged(server);
    });

    /** "Don't ask again" was said about a server that is gone; the next one of its name asks. */
    const askAgain = Effect.fn("McpSignInCleanup.askAgain")(
      function* (names: Set<string>) {
        const { dismissedMcpSignIns: dismissed } = yield* settings.getSettings;
        const rest = dismissed.filter((name) => !names.has(name));
        if (rest.length < dismissed.length) {
          yield* settings.updateSettings({ dismissedMcpSignIns: rest });
        }
      },
      Effect.ignoreCause({ log: true }),
    );

    // Subscribed before the read, so a change in between is still compared with it.
    const changes = yield* settings.subscribeChanges;
    let known = yield* settings.getSettings.pipe(
      Effect.map(httpServers),
      Effect.orElseSucceed(() => new Map<string, ConfiguredMcpServer>()),
    );
    yield* changes.pipe(
      Stream.runForEach((next) =>
        Effect.gen(function* () {
          const current = httpServers(next);
          const removed = [...known].filter(([key]) => !current.has(key));
          known = current;
          if (removed.length > 0) {
            yield* askAgain(new Set(removed.map(([, server]) => server.name)));
          }
          for (const [key, server] of removed) {
            yield* forget(server).pipe(
              Effect.catch(() =>
                Effect.logWarning("mcp-sign-in.cleanup-failed", { server: server.name }).pipe(
                  // Tried again on the next change.
                  Effect.andThen(Effect.sync(() => known.set(key, server))),
                ),
              ),
            );
          }
        }),
      ),
      Effect.forkScoped,
    );
  }),
);
