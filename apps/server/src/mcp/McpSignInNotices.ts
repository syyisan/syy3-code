import { CommandId, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { gatewayServesThread } from "./mcpGatewayPolicy.ts";

export class McpSignInNotices extends Context.Service<
  McpSignInNotices,
  {
    /**
     * Shows the thread a Sign in notice for a server T3 holds no usable grant for. The agent's
     * own client never sees the upstream, so only T3 can ask; once per run, and never for a
     * server whose notice the user turned off.
     */
    readonly announce: (threadId: ThreadId, server: string) => Effect.Effect<void>;
  }
>()("t3/mcp/McpSignInNotices") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settings = Option.some(yield* ServerSettings.ServerSettingsService);
  const announce = Effect.fn("McpSignInNotices.announce")(
    function* (threadId: ThreadId, server: string) {
      if (yield* ServerSettings.mcpSignInNoticeDismissed(settings, server)) return;
      const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["running", "waiting"],
      });
      if (!gatewayServesThread(thread)) return;
      const run = runs.findLast((candidate) => candidate.providerThreadId !== null);
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const commandId = CommandId.make(`command:mcp-gateway:sign-in:${run.id}:${server}`);
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({
                runId: run.id,
                signal: `mcp-gateway-sign-in:${server}`,
              }),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position.
              ordinal: 0,
              status: "completed",
              title: `MCP server ${server} needs a sign-in`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `Sign in to ${server} in ${APP_NAME} for the agent to use it.`,
              mcpSignIn: { server },
            },
          },
        ],
      });
    },
    (effect, threadId: ThreadId, server: string) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("mcp-gateway.sign-in-notice-failed", {
            threadId,
            server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );
  return McpSignInNotices.of({ announce });
});

export const layer = Layer.effect(McpSignInNotices, make);
