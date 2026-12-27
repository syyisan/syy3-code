// Failed servers are cleared by their next successful start. This covers those that won't start
// again: turned off, removed or changed in settings, or known only to a thread that is gone.
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const configOf = (settings: ServerSettingsValue, name: string, projectId: string | null) => {
  const servers =
    projectId === null
      ? settings.mcpServers
      : (Object.entries(settings.projectSettingsOverrides).find(([id]) => id === projectId)?.[1]
          ?.mcpServers ?? {});
  return JSON.stringify(Object.hasOwn(servers, name) ? servers[name] : undefined);
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    // Subscribed before the read, so a change in between is still compared with it.
    const changes = yield* settings.subscribeChanges;
    let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    yield* changes.pipe(
      Stream.runForEach((current) => {
        const before = previous;
        previous = current;
        return sessions.clearStartupFailures(({ name, definedBy, projectId }) =>
          definedBy === "agent"
            ? isAgentMcpServerOff(current, name)
            : before !== undefined &&
              configOf(before, name, projectId) !== configOf(current, name, projectId),
        );
      }),
      Effect.forkScoped,
    );
    yield* threads.streamReactorEvents("lifecycle").pipe(
      Stream.runForEach((event) =>
        event.type === "thread.deleted" ||
        event.type === "thread.archived" ||
        (event.type === "thread.metadata-updated" && event.payload.handoff?.state === "departed")
          ? sessions.forgetStartupFailures(event.threadId)
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
  }),
);
