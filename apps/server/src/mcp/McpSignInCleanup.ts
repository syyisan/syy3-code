// A sign-in belongs to a server's name and address. Whatever removes, renames or moves a server
// (one patch, a full save, a hand-edited file, a deleted project), T3 forgets the sign-in then.
import type { ResolvedMcpServer, ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import {
  allConfiguredMcpServers,
  type ConfiguredMcpServer,
  expandMcpServers,
  mcpServerUrl,
} from "./configuredMcpServers.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";

/**
 * Whether another configured server shares this one's sign-in and can use it. Sharing the name and
 * address isn't enough: a sign-in issued to another client is of no use to it.
 */
export const signInStillUsed = Effect.fn("signInStillUsed")(function* (
  oauth: McpClientOAuth.McpClientOAuth["Service"],
  server: ResolvedMcpServer,
  others: ReadonlyArray<ResolvedMcpServer>,
) {
  const sharing = (yield* expandMcpServers(
    others.filter(({ name }) => name === server.name),
  )).filter((other) => other !== undefined && mcpServerUrl(other) === mcpServerUrl(server));
  for (const other of sharing) {
    if (other !== undefined && (yield* oauth.holdsToken(other))) return true;
  }
  // Nothing to forget, and a sign-in the other server has under way must not be dropped.
  return sharing.length > 0 && !(yield* oauth.ownsSignIn(server));
});

const httpServers = (settings: ServerSettingsValue) =>
  new Map(
    allConfiguredMcpServers(settings).flatMap((server): Array<[string, ConfiguredMcpServer]> => {
      const url = mcpServerUrl(server);
      return url === undefined ? [] : [[`${server.name}\u0000${url}`, server]];
    }),
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const gateway = yield* McpGateway.McpGateway;
    const oauth = yield* McpClientOAuth.McpClientOAuth;

    const forget = Effect.fn("McpSignInCleanup.forget")(function* (
      configured: ConfiguredMcpServer,
      remaining: ReadonlyArray<ConfiguredMcpServer>,
    ) {
      const [server] = yield* expandMcpServers([configured]);
      if (server === undefined) {
        // Without its variables the address, and so the sign-in, can't be told.
        return yield* Effect.logWarning("mcp-sign-in.cleanup-skipped", { server: configured.name });
      }
      if (yield* signInStillUsed(oauth, server, remaining)) return;
      yield* oauth.signOut(server);
      yield* gateway.serverChanged(server.name, mcpServerUrl(server));
    });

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
          for (const [key, server] of removed) {
            yield* forget(server, [...current.values()]).pipe(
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
