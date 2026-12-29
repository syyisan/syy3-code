import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  OrchestrationV2Command,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-restart-test");
const initialSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-a",
} satisfies ModelSelection;
const replacementSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-b",
} satisfies ModelSelection;
const seedSelection = {
  instanceId: providerInstanceId,
  model: "seed-model",
} satisfies ModelSelection;
const modelSwitches = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.modelSwitch !== undefined ? [item.modelSwitch] : [],
  );
const pooledCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const exclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
  },
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
}

interface RestartAdapterState {
  readonly activeTurn: ActiveTurn | null;
  readonly opened: ReadonlyArray<{
    readonly model: string | null;
    readonly cwd: string | null;
  }>;
  readonly started: ReadonlyArray<{
    readonly model: string;
    readonly cwd: string | null;
    readonly attemptId: string;
  }>;
  readonly closedSessionCount: number;
  readonly failedReplacementOpen: boolean;
}

function makeRestartAdapter(
  state: Ref.Ref<RestartAdapterState>,
  sessionCapabilities: OrchestrationV2ProviderCapabilities = pooledCapabilities,
  providerInstanceId = initialSelection.instanceId,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(sessionCapabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        current.model === target.model
          ? ({ type: "apply_on_next_turn" } as const)
          : ({ type: "restart_session" } as const),
      ),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const failThisOpen = yield* Ref.modify(state, (current) => {
          const shouldFail =
            sessionInput.modelSelection.model === replacementSelection.model &&
            !current.failedReplacementOpen;
          return [
            shouldFail,
            {
              ...current,
              failedReplacementOpen: current.failedReplacementOpen || shouldFail,
              opened: [
                ...current.opened,
                {
                  model: sessionInput.modelSelection.model,
                  cwd: sessionInput.runtimePolicy.cwd,
                },
              ],
            },
          ] as const;
        });
        if (failThisOpen) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "simulated replacement open failure",
          });
        }

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: sessionCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Effect.addFinalizer(() =>
          Ref.update(state, (current) => ({
            ...current,
            closedSessionCount: current.closedSessionCount + 1,
          })),
        );

        const publishTerminal = (active: ActiveTurn, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                started: [
                  ...current.started,
                  {
                    model: input.modelSelection.model,
                    cwd: input.runtimePolicy.cwd,
                    attemptId: input.attemptId,
                  },
                ],
              }));
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              if (input.modelSelection.model === initialSelection.model) {
                const occurredAt = yield* DateTime.now;
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: active }));
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: active.providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${active.providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "running",
                    startedAt: occurredAt,
                    completedAt: null,
                  },
                });
                return;
              }
              yield* publishTerminal(active, "completed");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Effect.gen(function* () {
              const active = (yield* Ref.get(state)).activeTurn;
              if (active !== null) {
                const updatedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_thread.updated",
                  driver,
                  providerThread: {
                    ...active.input.providerThread,
                    status: "idle",
                    updatedAt,
                  },
                });
                yield* publishTerminal(active, "interrupted");
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: null }));
              }
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

/** The update a run repeats once its checkpoint is saved. Before it, a new message still queues. */
const isRunSaved = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" &&
  event.payload.status === "completed" &&
  event.payload.checkpointId !== null;

it.live("releases a session that was still opening when its thread was deleted", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delete-while-connecting");
    const opening = yield* Deferred.make<ProviderSessionId>();
    const finishOpening = yield* Deferred.make<void>();
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const adapter = makeRestartAdapter(state);
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.tap(() => Deferred.succeed(opening, input.providerSessionId)),
          Effect.tap(() => Deferred.await(finishOpening)),
        ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread:delete-while-connecting");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:create"),
        threadId,
        projectId: ProjectId.make("project:delete-while-connecting"),
        title: "Delete while connecting",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:send"),
        threadId,
        messageId: MessageId.make("message:delete-while-connecting"),
        text: "Review this worktree",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      const sessionId = yield* Deferred.await(opening);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-while-connecting:delete"),
        threadId,
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.deletedAt);
      yield* Deferred.succeed(finishOpening, undefined);
      yield* Fiber.join(draining);
      assert.isFalse(yield* sessions.isLive(sessionId));
      assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "delete-while-connecting" }, registry, {
          runEffectWorker: false,
        }),
      ),
    );
  }),
);

it.live("retries a failed selection restart session open before completing", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-lifecycle");
    const threadId = ThreadId.make("thread:selection-restart-lifecycle");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const layerRegistry = ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state));

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart"),
        title: "Selection restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(running);
      yield* worker.drain();
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(activeProjection.providerTurns.some((turn) => turn.status === "running"));
      const activeRunId = activeProjection.runs[0]?.id;
      if (activeRunId === undefined) {
        return yield* Effect.die("active restart test run is missing");
      }

      const completed = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(isRunSaved),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:second"),
        threadId,
        messageId: MessageId.make("message:selection-restart:second"),
        text: "second",
        attachments: [],
        modelSelection: replacementSelection,
        dispatchMode: { type: "restart_active", targetRunId: activeRunId },
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-lifecycle" },
          layerRegistry,
        ),
      ),
    );
    const { projection, captured } = result;

    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(projection.attempts, 2);
    assert.deepEqual(
      projection.attempts.map((attempt) => attempt.status),
      ["superseded", "completed"],
    );
    assert.deepEqual(
      projection.providerTurns.map((turn) => turn.status),
      ["interrupted", "completed"],
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
      ),
      "selection restart supersede must not project hard-Stop interrupt items",
    );
    assert.equal(projection.runs.at(-1)?.modelSelection.model, replacementSelection.model);
    assert.deepEqual(modelSwitches(projection), [
      { from: initialSelection, to: replacementSelection },
    ]);
    assert.equal(projection.runs.at(-1)?.status, "completed");
    assert.isTrue(captured.failedReplacementOpen);
    assert.equal(captured.closedSessionCount, 0);
    assert.deepEqual(
      captured.opened.map((open) => [open.model, open.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.deepEqual(
      captured.started.map((turn) => [turn.model, turn.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.notEqual(
      projection.providerSessions[0]?.id,
      projection.providerThreads[0]?.providerSessionId,
    );
    assert.equal(
      projection.providerThreads[0]?.providerSessionId,
      projection.providerSessions.find((session) => session.model === replacementSelection.model)
        ?.id,
    );
  }),
);

// regression: #22971 an exclusive session closes on detach; that failed the run and held the queue
it.live.each(["pooled", "exclusive"] as const)(
  "a workspace handoff on a %s session completes its run and starts the queued continuation",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`workspace-handoff-${mode}`);
      const handoffCwd = yield* checkpointWorkspace(`workspace-handoff-${mode}-target`);
      const threadId = ThreadId.make(`thread:workspace-handoff:${mode}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const base = makeRestartAdapter(
        state,
        mode === "pooled" ? pooledCapabilities : exclusiveCapabilities,
      );
      const handoffToolId = TurnItemId.make(`turn-item:workspace-handoff:${mode}:tool`);
      let handoffTurn: ProviderAdapter.ProviderAdapterV2TurnInput | undefined;
      // A session that closes on detach is never asked to interrupt: Claude's cannot answer.
      // Its turn is inside the handoff's own tool call, which the closed session never ends.
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...base,
        openSession: (input) =>
          Effect.gen(function* () {
            const session = yield* base.openSession(input);
            const toolEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const offerTool = (
              turn: ProviderAdapter.ProviderAdapterV2TurnInput,
              status: "running" | "interrupted",
            ) =>
              DateTime.now.pipe(
                Effect.flatMap((now) =>
                  Queue.offer(toolEvents, {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      id: handoffToolId,
                      type: "dynamic_tool",
                      threadId: turn.threadId,
                      runId: turn.runId,
                      nodeId: turn.rootNodeId,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 1,
                      status,
                      title: "t3_worktree_handoff",
                      toolName:
                        mode === "exclusive"
                          ? "mcp__t3-code__t3_worktree_handoff"
                          : "t3-code.t3_worktree_handoff",
                      input: { branch: "repro-handoff" },
                      output: null,
                      startedAt: now,
                      completedAt: status === "running" ? null : now,
                      updatedAt: now,
                    },
                  }),
                ),
              );
            return {
              ...session,
              events: Stream.merge(session.events, Stream.fromQueue(toolEvents)),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  yield* session.startTurn(turn);
                  if (handoffTurn !== undefined) return;
                  handoffTurn = turn;
                  yield* offerTool(turn, "running");
                }),
              interruptTurn: (interrupt) =>
                mode === "exclusive"
                  ? Effect.die("an exclusive handoff must not interrupt")
                  : Effect.gen(function* () {
                      if (handoffTurn !== undefined) yield* offerTool(handoffTurn, "interrupted");
                      yield* session.interruptTurn(interrupt);
                    }),
            };
          }),
      };
      const layerRegistry = ProviderAdapterRegistry.layerSingle(adapter);

      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:create"),
          threadId,
          projectId: ProjectId.make("project:workspace-handoff"),
          title: "Workspace handoff",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const running = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:first"),
          threadId,
          messageId: MessageId.make("message:workspace-handoff:first"),
          text: "move to a worktree",
          attachments: [],
          modelSelection: initialSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(running);
        yield* worker.drain();

        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status !== "running" &&
                event.payload.status !== "queued" &&
                event.payload.status !== "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // The continuation starts from an async run.updated reaction, which drain alone does not await.
        const continuationRunning = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // What t3_worktree_handoff dispatches while the calling turn is still running.
        const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
        const bound = yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:workspace-handoff:rebind"),
          threadId,
          branch: "repro-handoff",
          worktreePath: handoffCwd,
          continuation: {
            messageId: MessageId.make("message:workspace-handoff:continuation"),
            resumeRunId: runId,
          },
        });
        // The detach can settle the run at once, so its follow-up must exist in the same commit.
        assert.deepEqual(
          bound.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload.status] : [],
          ),
          ["queued"],
        );
        yield* Fiber.join(settled);
        yield* Fiber.join(continuationRunning);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `workspace-handoff-${mode}` },
            layerRegistry,
          ),
        ),
      );

      assert.equal(projection.thread.worktreePath, handoffCwd);
      assert.equal(projection.runs[0]?.status, "completed");
      assert.isNotNull(projection.runs[0]?.checkpointId ?? null);
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "run_interrupt_result" || item.type === "error",
        ),
        "an intentional workspace handoff must not project an interrupt result or a failure",
      );
      // regression: #39410 the handoff's tool call stayed running after its session closed.
      assert.equal(
        projection.turnItems.find((item) => item.id === handoffToolId)?.status,
        "completed",
      );
      assert.deepEqual(
        (yield* Ref.get(state)).started.map((turn) => turn.cwd),
        [cwd, handoffCwd],
      );
    }),
);

it.live.each([
  { caller: "was stopped", stop: true, runs: 1, legacy: false },
  { caller: "is still running", stop: false, runs: 2, legacy: false },
  { caller: "was stopped (legacy)", stop: true, runs: 1, legacy: true },
  { caller: "is still running (legacy)", stop: false, runs: 2, legacy: true },
])("a handoff whose caller $caller leaves $runs run(s)", ({ stop, runs, legacy }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("handoff-stop");
    const handoffCwd = yield* checkpointWorkspace("handoff-stop-target");
    const threadId = ThreadId.make("thread:handoff-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const { bound, projection } = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:handoff-stop:create"),
        threadId,
        projectId: ProjectId.make("project:handoff-stop"),
        title: "Stop before a handoff",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:handoff-stop:first"),
        threadId,
        messageId: MessageId.make("message:handoff-stop:first"),
        text: "move to a worktree",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      if (stop) {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:handoff-stop:stop"),
          threadId,
        });
      }
      const command = yield* decodeCommand({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:handoff-stop:rebind"),
        threadId,
        worktreePath: handoffCwd,
        continuation: {
          messageId: MessageId.make("message:handoff-stop:continuation"),
          resumeRunId: runId,
          ...(legacy ? { text: "Continue the original work here." } : {}),
        },
      });
      const bound = yield* orchestrator.dispatch(command);
      return { bound, projection: yield* orchestrator.getThreadProjection(threadId) };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "handoff-stop" },
          ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state)),
        ),
      ),
    );

    assert.equal(projection.thread.worktreePath, handoffCwd);
    assert.lengthOf(projection.runs, runs);
    if (legacy && !stop) {
      assert.include(
        projection.messages.map((message) => message.text),
        "Continue the original work here.",
      );
    }
    assert.lengthOf(
      bound.storedEvents.filter(({ event }) => event.type === "run.created"),
      runs - 1,
    );
  }),
);

it.live("Stop during a restart interrupts the turn the restart could not stop", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-stop");
    const threadId = ThreadId.make("thread:selection-restart-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const base = makeRestartAdapter(state);
    // A wedged provider ignores the restart's soft cancel; only Stop ends its turn.
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
              interrupt.requestRuntimeRestart === true
                ? session.interruptTurn(interrupt)
                : Effect.never,
          })),
        ),
    };

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart-stop"),
        title: "Stop during restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:steer"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:steer"),
        text: "Are you still going?",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:selection-restart-stop:stop"),
        threadId,
        runId,
      });
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-stop" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ),
      ),
    );

    assert.isNull(result.captured.activeTurn);
    assert.lengthOf(result.captured.started, 1);
    assert.equal(result.projection.runs[0]?.status, "interrupted");
    assert.deepEqual(
      result.projection.providerTurns.map((turn) => turn.status),
      ["interrupted"],
    );
  }),
);

it.live("Stop during a restart ends the work the interrupted turn left in its session", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-leftover");
    const threadId = ThreadId.make("thread:selection-restart-leftover");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const base = makeRestartAdapter(state);
    const stops = yield* Queue.unbounded<ProviderTurnId>();
    const restarting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            closeSessionOnStop: true as const,
            startTurn: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
              turn.message.text === "first"
                ? session.startTurn(turn)
                : Deferred.succeed(restarting, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
            interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
              (interrupt.requestRuntimeRestart === true
                ? Queue.offer(stops, interrupt.providerTurnId)
                : Effect.void
              ).pipe(Effect.andThen(session.interruptTurn(interrupt))),
          })),
        ),
    };

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-leftover:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart-leftover"),
        title: "Stop after steering",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-leftover:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart-leftover:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-leftover:steer"),
        threadId,
        messageId: MessageId.make("message:selection-restart-leftover:steer"),
        text: "Are you still going?",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      const firstTurnId = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!.id;
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(restarting);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).providerTurns.map(
          (turn) => turn.status,
        ),
        ["interrupted"],
      );
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:selection-restart-leftover:stop"),
        threadId,
        runId,
      });
      const stoppedTurn = yield* Effect.raceFirst(
        Queue.take(stops),
        worker.drain().pipe(Effect.as("none")),
      );
      assert.equal(stoppedTurn, firstTurnId);
      yield* Deferred.succeed(release, undefined);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-leftover" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ),
      ),
    );
  }),
);

it.live(
  "restarts the live session on a model change when a newer stopped session record exists",
  () =>
    Effect.gen(function* () {
      const name = "selection-restart-dead-stopped";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const layerRegistry = ProviderAdapterRegistry.layerSingle(
        makeRestartAdapter(state, exclusiveCapabilities),
      );

      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (step: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(isRunSaved),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: seedSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const first = yield* dispatch("first", seedSelection);
        const liveSession = first.providerSessions.find(
          (session) => session.status !== "stopped" && session.status !== "error",
        );
        assert.isDefined(liveSession);

        const deadAt = yield* DateTime.now;
        const deadSession: OrchestrationV2ProviderSession = {
          id: ProviderSessionId.make(`session:${name}:dead`),
          driver,
          providerInstanceId,
          status: "ready",
          cwd,
          model: seedSelection.model,
          capabilities: exclusiveCapabilities,
          createdAt: deadAt,
          updatedAt: deadAt,
          lastError: null,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${name}:dead-attached`),
              type: "provider-session.attached",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: deadSession,
            },
            {
              id: EventId.make(`event:${name}:dead-updated`),
              type: "provider-session.updated",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: {
                ...deadSession,
                status: "stopped",
                updatedAt: deadAt,
                lastError: null,
              },
            },
          ],
        });

        const switchCommandId = CommandId.make(`${name}:switch`);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: switchCommandId,
          threadId,
          modelSelection: replacementSelection,
        });
        yield* worker.drain();
        const storedSwitchEvents = yield* eventSink
          .readByCommandId({ commandId: switchCommandId })
          .pipe(Stream.runCollect);
        const detachedSessionIds = [...storedSwitchEvents].flatMap((stored) =>
          stored.event.type === "provider-session.detached"
            ? [stored.event.payload.providerSessionId]
            : [],
        );

        const second = yield* dispatch("second", replacementSelection);
        return {
          projection: second,
          captured: yield* Ref.get(state),
          liveSessionId: liveSession.id,
          detachedSessionIds,
        };
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));

      const { projection, captured } = result;
      assert.lengthOf(projection.runs, 2);
      assert.equal(projection.runs[1]?.modelSelection.model, replacementSelection.model);
      assert.deepEqual(modelSwitches(projection), [
        { from: seedSelection, to: replacementSelection },
      ]);
      assert.deepEqual(result.detachedSessionIds, [result.liveSessionId]);
      assert.equal(captured.closedSessionCount, 1);
      assert.deepEqual(
        captured.opened.map((open) => open.model),
        [seedSelection.model, replacementSelection.model],
      );
      assert.deepEqual(
        captured.started.map((turn) => turn.model),
        [seedSelection.model, replacementSelection.model],
      );
      const servingSession = projection.providerSessions.find(
        (session) =>
          session.id ===
          projection.providerThreads.find(
            (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
          )?.providerSessionId,
      );
      assert.equal(servingSession?.model, replacementSelection.model);
    }),
);

const accountSwitchModes = [
  "active",
  "idle",
  "selection-command",
  "pooled",
  "separate-home",
  "separate-home-compacted",
  "active-separate-home",
] as const;

it.live.each(accountSwitchModes)(
  "preserves native history only for compatible account switches (%s)",
  (mode) =>
    Effect.gen(function* () {
      const name = `shared-home-${mode}`;
      const active = mode === "active" || mode === "active-separate-home";
      const separateHome = mode.includes("separate-home");
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const targetId = ProviderInstanceId.make("codex-shadow-account");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const resumes: Array<{
        instanceId: ProviderInstanceId;
        nativeId: string | null | undefined;
      }> = [];
      const messages: string[] = [];
      const capabilities = mode === "pooled" ? pooledCapabilities : exclusiveCapabilities;
      const adapters = [providerInstanceId, targetId].map((instanceId) => {
        const base = makeRestartAdapter(state, capabilities, instanceId);
        return {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                resumeThread: (input) =>
                  Effect.gen(function* () {
                    resumes.push({
                      instanceId,
                      nativeId: input.providerThread.nativeThreadRef?.nativeId,
                    });
                    return yield* session.resumeThread(input);
                  }),
                startTurn: (input) =>
                  Effect.gen(function* () {
                    messages.push(input.message.text);
                    yield* session.startTurn(input);
                  }),
              })),
            ),
        } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
      });
      const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: (instanceId) =>
          Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
        list: () => Effect.succeed([providerInstanceId, targetId]),
        getMetadata: (instanceId) =>
          Effect.succeed({
            driver,
            continuationKey: separateHome ? `codex:home:/${instanceId}` : "codex:home:/shared",
            enabled: true,
            capabilities,
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const selection = {
          ...initialSelection,
          model: active ? initialSelection.model : "complete",
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const dispatch = (step: string, modelSelection: ModelSelection, targetRunId?: RunId) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) =>
                active && step === "first"
                  ? event.type === "provider-turn.updated" && event.payload.status === "running"
                  : isRunSaved(event),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode:
                targetRunId === undefined
                  ? { type: "start_immediately" }
                  : { type: "restart_active", targetRunId },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const first = yield* dispatch("first", selection);
        const originalThread = first.providerThreads.find(
          (thread) => thread.id === first.thread.activeProviderThreadId,
        )!;
        const targetSelection = { instanceId: targetId, model: "complete" };
        if (mode === "selection-command") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`${name}:switch`),
            threadId,
            modelSelection: targetSelection,
          });
          yield* worker.drain();
        }
        const second = yield* dispatch(
          "second",
          targetSelection,
          active ? first.runs[0]!.id : undefined,
        );
        const targetThread = second.providerThreads.find(
          (thread) => thread.id === second.thread.activeProviderThreadId,
        )!;
        if (separateHome) {
          assert.notEqual(targetThread.id, originalThread.id);
          assert.lengthOf(second.contextHandoffs, 1);
          assert.deepEqual(
            second.turnItems.flatMap((item) =>
              item.type === "handoff" ? [item.contextHandoffId] : [],
            ),
            [second.contextHandoffs[0]!.id],
          );
          assert.lengthOf(second.contextTransfers, 1);
          assert.isEmpty(resumes);
          assert.notEqual(messages[1], "second");
          if (active) return;
          const secondRun = second.runs.at(-1)!;
          if (mode === "separate-home-compacted") {
            const eventSink = yield* EventSink.EventSinkV2;
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`event:${name}:compaction`),
                  type: "turn-item.updated",
                  threadId,
                  runId: secondRun.id,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make(`${name}:compaction`),
                    threadId,
                    runId: secondRun.id,
                    nodeId: secondRun.rootNodeId,
                    providerThreadId: targetThread.id,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1_000,
                    status: "completed",
                    title: null,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "compaction",
                    driver,
                  },
                },
              ],
            });
          }
          const back = yield* dispatch("back", selection);
          if (mode === "separate-home-compacted") {
            // The old session still holds what the other account compacted away.
            assert.notEqual(back.thread.activeProviderThreadId, originalThread.id);
            assert.equal(back.contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          } else {
            assert.equal(back.thread.activeProviderThreadId, originalThread.id);
          }
          return;
        }
        assert.equal(targetThread.id, originalThread.id);
        assert.deepEqual(targetThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(targetThread.providerInstanceId, targetId);
        assert.notEqual(targetThread.providerSessionId, originalThread.providerSessionId);
        assert.isEmpty(second.contextHandoffs);
        assert.isEmpty(second.contextTransfers);
        assert.deepEqual(resumes, [
          { instanceId: targetId, nativeId: originalThread.nativeThreadRef?.nativeId },
        ]);
        assert.deepEqual(messages, ["first", "second"]);
        assert.equal((yield* Ref.get(state)).closedSessionCount, mode === "pooled" ? 0 : 1);
        if (mode === "pooled") {
          assert.isFalse(
            second.providerSessions.some(
              (session) => session.id === originalThread.providerSessionId,
            ),
          );
        }
        const third = yield* dispatch("third", { ...selection, model: "complete" });
        const returnedThread = third.providerThreads.find(
          (thread) => thread.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(returnedThread.id, originalThread.id);
        assert.deepEqual(returnedThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(returnedThread.providerInstanceId, providerInstanceId);
        assert.isEmpty(third.contextHandoffs);
        assert.deepEqual(messages, ["first", "second", "third"]);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
    }),
);

it.live("messages queued before and after another account compacts share one new session", () =>
  Effect.gen(function* () {
    const name = "queued-past-compaction";
    const cwd = yield* checkpointWorkspace(name);
    const threadId = ThreadId.make(`thread:${name}`);
    const compactingId = ProviderInstanceId.make("codex-shadow-account");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: true,
    });
    const reported = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const adapters = [providerInstanceId, compactingId].map((instanceId) => {
      const base = makeRestartAdapter(state, exclusiveCapabilities, instanceId);
      return instanceId === providerInstanceId
        ? base
        : ({
            ...base,
            openSession: (input) =>
              base.openSession(input).pipe(
                Effect.map((session) => ({
                  ...session,
                  events: Stream.merge(session.events, Stream.fromQueue(reported)),
                })),
              ),
          } satisfies ProviderAdapter.ProviderAdapterV2["Service"]);
    });
    const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: (instanceId) =>
        Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
      list: () => Effect.succeed([providerInstanceId, compactingId]),
      getMetadata: (instanceId) =>
        Effect.succeed({
          driver,
          continuationKey: `codex:home:/${instanceId}`,
          enabled: true,
          capabilities: exclusiveCapabilities,
        }),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const selection = { ...initialSelection, model: "complete" };
      const saw = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const runCompleted = saw(isRunSaved);
      const send = (
        text: string,
        modelSelection: ModelSelection,
        type: "start_immediately" | "queue_after_active",
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${name}:${text}`),
          threadId,
          messageId: MessageId.make(`${name}:${text}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type },
          createdBy: "user",
          creationSource: "web",
        });
      const read = orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${name}:create`),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: name,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const firstCompleted = yield* runCompleted;
      yield* send("first", selection, "start_immediately");
      yield* worker.drain();
      yield* Fiber.join(firstCompleted);
      yield* worker.drain();
      const originalId = (yield* read).thread.activeProviderThreadId;

      const running = yield* saw(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* send(
        "second",
        { instanceId: compactingId, model: initialSelection.model },
        "start_immediately",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const { input: compacting, providerTurnId } = (yield* Ref.get(state)).activeTurn!;

      yield* send("before", selection, "queue_after_active");
      // It reserved the session the other account is about to compact past.
      assert.equal((yield* read).runs.at(-1)?.providerThreadId, originalId);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:${name}:compaction`),
            type: "turn-item.updated",
            threadId,
            runId: compacting.runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${name}:compaction`),
              threadId,
              runId: compacting.runId,
              nodeId: compacting.rootNodeId,
              providerThreadId: compacting.providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1_000,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "compaction",
              driver,
            },
          },
        ],
      });
      yield* send("after", selection, "queue_after_active");

      const secondCompleted = yield* runCompleted;
      yield* Queue.offer(reported, {
        type: "turn.terminal",
        driver,
        providerThreadId: compacting.providerThread.id,
        providerTurnId,
        runOrdinal: compacting.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(secondCompleted);
      yield* worker.drain();
      for (const _queued of ["before", "after"]) {
        const completed = yield* runCompleted;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(completed);
        yield* worker.drain();
      }

      const { runs, providerThreads } = yield* read;
      assert.deepEqual(
        runs.map((run) => run.status),
        ["completed", "completed", "completed", "completed"],
      );
      const [before, after] = runs.slice(2).map((run) => run.providerThreadId);
      assert.notEqual(before, originalId);
      assert.equal(after, before);
      assert.equal(
        providerThreads.find((providerThread) => providerThread.id === before)?.providerInstanceId,
        providerInstanceId,
      );
    }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
  }),
);

// Thread IDs hold colons, which Windows file names cannot.
const fileOf = (threadId: ThreadId) => `${threadId.replaceAll(":", "-")}.txt`;

it.live.each([
  ["startup", "user"],
  ["startup", "scheduled task"],
  ["shutdown", "user"],
] as const)(
  "a %s during worktree setup keeps the next %s message out of the project checkout",
  ([trigger, sender]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktree = yield* checkpointWorkspace("worktree-setup-restart");
      const projectId = ProjectId.make("project:worktree-setup-restart");
      const threadId = ThreadId.make("thread:worktree-setup-restart");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const adapter = makeRestartAdapter(state);
      // Stands in for an agent that edits files wherever its turn runs.
      const writingAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        openSession: (input) =>
          adapter.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              startTurn: (turn) =>
                fs
                  .writeFileString(path.join(turn.runtimePolicy.cwd!, fileOf(turn.threadId)), "")
                  .pipe(Effect.orDie, Effect.andThen(session.startTurn(turn))),
            })),
          ),
      };

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const eventSink = yield* EventSink.EventSinkV2;
        const create = (id: ThreadId) => ({
          type: "thread.create" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          commandId: CommandId.make(`command:${id}:create`),
          threadId: id,
          projectId,
          title: "Worktree setup restart",
          modelSelection: seedSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
        });
        const send = (id: ThreadId, scheduled = false) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${id}:send`),
            threadId: id,
            messageId: MessageId.make(`message:${id}:send`),
            ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:recurring") } : {}),
            text: "edit files",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const completed = (id: ThreadId, ordinal: number) =>
          eventSink.stream({ threadId: id, afterSequence: 0 }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );

        // A thread without a worktree works in the project checkout, which shows where that is.
        const localThreadId = ThreadId.make("thread:local");
        yield* orchestrator.dispatch(create(localThreadId));
        yield* send(localThreadId);
        yield* completed(localThreadId, 1);
        // Recovery takes back leases, so let the worker finish first.
        yield* worker.drain();
        const checkout = (yield* Ref.get(state)).started[0]!.cwd!;
        const before = yield* fs.readDirectory(checkout);
        assert.include(before, fileOf(localThreadId));

        yield* orchestrator.dispatch({
          ...create(threadId),
          initialMessage: {
            messageId: MessageId.make("message:worktree-setup-restart:first"),
            text: "edit files",
            attachments: [],
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          },
        });
        yield* recovery.reconcile(trigger);
        yield* send(threadId, sender === "scheduled task");
        yield* worker.drain();
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        assert.deepEqual(yield* fs.readDirectory(checkout), before);

        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const runId = runs[0]!.id;
        yield* orchestrator.dispatch({
          type: "prepared-run.retry",
          commandId: CommandId.make("command:worktree-setup-restart:retry"),
          threadId,
          runId,
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:worktree-setup-restart:bind"),
          threadId,
          worktreePath: worktree,
        });
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("command:worktree-setup-restart:release"),
          threadId,
          runId,
        });
        yield* completed(threadId, 2);
        assert.deepEqual(
          (yield* Ref.get(state)).started.slice(1).map((turn) => turn.cwd),
          [worktree, worktree],
        );
        assert.include(yield* fs.readDirectory(worktree), fileOf(threadId));
        assert.deepEqual(yield* fs.readDirectory(checkout), before);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "worktree-setup-restart" },
            ProviderAdapterRegistry.layerSingle(writingAdapter),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
