import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(["before the follow-up loads its thread", "while the follow-up's thread loads"])(
  "background work that ends %s is not listed as running",
  (when) =>
    Effect.gen(function* () {
      const duringLoad = when.startsWith("while");
      const cwd = yield* checkpointWorkspace("background-roster-follow-up");
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
      let onResume: Effect.Effect<void> = Effect.void;
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) =>
                Effect.suspend(() => onResume).pipe(Effect.as(providerThread)),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: null,
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-roster-follow-up");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const running = watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        const roster = Effect.fnUntraced(function* (
          pendingBackgroundTasks: NonNullable<
            OrchestrationV2ProviderThread["pendingBackgroundTasks"]
          >,
        ) {
          const stored = yield* watch(
            (event) =>
              event.type === "provider-thread.updated" &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) === pendingBackgroundTasks.length,
          );
          yield* Queue.offer(events, {
            type: "provider_thread.updated",
            driver,
            providerThread: {
              ...started[0]!.providerThread,
              updatedAt: yield* DateTime.now,
              pendingBackgroundTasks,
            },
          });
          yield* Fiber.join(stored);
        });
        const send = (id: string, model = modelSelection.model) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            modelSelection: { instanceId, model },
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:background-roster-follow-up"),
          title: "Background roster",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* running;
        yield* send("start-build");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        const first = started[0]!;
        yield* roster([{ taskId: "running-build", kind: "command", runId: first.runId }]);
        const completed = yield* watch(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: first.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${first.attemptId}`),
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(completed);
        yield* worker.drain();

        const secondRunning = yield* running;
        const scope = yield* Effect.scope;
        let clearedDuringLoad = false;
        if (duringLoad) {
          onResume = Effect.suspend(() => {
            onResume = Effect.void;
            clearedDuringLoad = true;
            return roster([]).pipe(Scope.provide(scope), Effect.orDie);
          });
          yield* send("check-migration", "another-model");
        } else {
          yield* send("check-migration");
          yield* roster([]);
        }
        yield* worker.drain();
        yield* Fiber.join(secondRunning);

        assert.lengthOf(started, 2);
        assert.equal(clearedDuringLoad, duringLoad);
        assert.deepEqual(started[1]!.providerThread.pendingBackgroundTasks ?? [], []);
        const { providerThreads } = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(providerThreads[0]?.pendingBackgroundTasks ?? [], []);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "background-roster-follow-up" },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }),
);
