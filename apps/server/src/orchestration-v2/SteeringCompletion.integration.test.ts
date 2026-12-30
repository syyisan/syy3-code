import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import {
  ChatAttachmentId,
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  GuestMessageId,
  GuestShareId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ScheduledTaskId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { SNOOZED_WAKE_NOTE } from "./pullRequestWatch.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("delivers $label when completion wins $timing", ({ mailbox, question, timing }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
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
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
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
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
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
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("mailbox:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("mailbox:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" ? yield* worker.runOnce().pipe(Effect.forkScoped) : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", `(…${taskId.slice(-4)})`);
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [],
  switchesRuntimeModeInSession = true,
  steering: {
    readonly reportsSteerAcceptance?: boolean;
    readonly activeSteeringInterruptsTools?: boolean;
    readonly supportsRestartSteerReceipts?: boolean;
    readonly alsoInstance?: ProviderInstanceId;
  } = {},
  wrapProjectionStore?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["wrapProjectionStore"],
  needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const otherEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    sessions: {
      ...CodexProviderCapabilitiesV2.sessions,
      supportsRuntimeModeSwitchInSession: switchesRuntimeModeInSession,
    },
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(steering.activeSteeringInterruptsTools === undefined
        ? {}
        : { activeSteeringInterruptsTools: steering.activeSteeringInterruptsTools }),
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapterFor = (
    instanceId: ProviderInstanceId,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    ...(needsOwnTurn === undefined ? {} : { needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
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
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ...(steering.reportsSteerAcceptance === undefined
            ? {}
            : { reportsSteerAcceptance: steering.reportsSteerAcceptance }),
          supportsRestartSteerReceipts: () => steering.supportsRestartSteerReceipts === true,
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(
                `provider-thread:${threadId}${instanceId === steering.alsoInstance ? ":other" : ""}`,
              ),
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
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              messages: [],
              runtimeRequests: [],
            }),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([
      adapterFor(instanceId, events),
      ...(steering.alsoInstance === undefined
        ? []
        : [adapterFor(steering.alsoInstance, otherEvents)]),
      ...extraAdapters,
    ]),
    { runEffectWorker: false, ...(wrapProjectionStore ? { wrapProjectionStore } : {}) },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return {
    cwd,
    events,
    otherEvents,
    started,
    steered,
    steeredSelections,
    interrupted,
    layer,
    startFirstTurn,
  };
});

it.effect.each([
  { status: "completed", background: false },
  { status: "completed", background: true },
  { status: "interrupted", background: false },
] as const)(
  "a turn that reports only its $status terminal ends once, and hands over (background: $background)",
  ({ status, background }) =>
    Effect.gen(function* () {
      const { events, started, interrupted, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness(`terminal-only-${status}-${background}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turnId = ProviderTurnId.make(`provider-turn:${first.attemptId}`);
        const saw = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const terminal = (providerTurnId: ProviderTurnId) =>
          Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: first.providerThread.id,
            providerTurnId,
            runOrdinal: first.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("next"),
          threadId,
          messageId: MessageId.make("message:next"),
          text: "next",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        // The end of a turn this run does not own is not its end.
        const replied = yield* saw((event) => event.type === "turn-item.updated");
        yield* terminal(ProviderTurnId.make("provider-turn:someone-else"));
        if (background) {
          yield* Queue.offer(events, {
            type: "background_work.updated",
            driver,
            providerTurnId: turnId,
            pending: true,
          });
        }
        const now = yield* DateTime.now;
        yield* Queue.offer(events, {
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: TurnItemId.make("turn-item:reply"),
            threadId,
            runId: first.runId,
            nodeId: first.rootNodeId,
            providerThreadId: first.providerThread.id,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 101,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("message:reply"),
            text: "still working",
            streaming: false,
          },
        });
        yield* Fiber.join(replied);
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        const during = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          during.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.equal(during.providerTurns[0]?.status, "running");
        assert.lengthOf(started, 1);

        const ended = yield* saw(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === status,
        );
        yield* terminal(turnId);
        yield* Fiber.join(ended);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const turn = after.providerTurns.find((candidate) => candidate.id === turnId);
        assert.equal(turn?.status, status);
        assert.isNotNull(turn?.completedAt);
        if (status === "completed") {
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.deepEqual(
            started.map((candidate) => candidate.message.text),
            ["first", "next"],
          );
        }
        // Leaving the session stops the turns still running there, not one that ended.
        yield* sessions.detach({
          threadId,
          providerSessionId: after.providerThreads[0]!.providerSessionId!,
        });
        assert.notInclude(interrupted, turnId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
  { notice: "pull request watch", goal: "active", steers: true },
  { notice: "pull request watch", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:goal-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              },
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const summary =
          notice === "pull request watch"
            ? "Pull request checks passed"
            : notice === "delegated task question"
              ? "summary" in row
                ? row.summary
                : "Delegated task has a question"
              : "Background command finished";
        const text =
          notice === "pull request watch" ? summary : `${summary}\nexit 0: built 12 files`;
        let notification: NonNullable<OrchestrationV2ConversationMessage["notification"]>;
        if (notice === "pull request watch") {
          const key = { host: "github.com", repository: "example/repo", number: 1 };
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("notice-watch"),
            threadId,
            ...key,
            watching: true,
            link: { url: "https://github.com/example/repo/pull/1", source: "agent" },
          });
          const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
          assert.isDefined(watch);
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("notice-watch-sync"),
            threadId,
            ...key,
            startedAt: watch.startedAt,
            watch,
            wake: {
              messageId,
              text,
              notification: { source: { kind: "monitor" }, outcome: "updated", summary },
            },
          });
          notification = {
            source: {
              kind: "monitor",
              pullRequest: { ...key, watchStartedAt: watch.startedAt, headSha: watch.headSha },
            },
            outcome: "updated",
            summary,
          };
        } else {
          notification =
            notice === "delegated task question"
              ? {
                  source: {
                    kind: "delegated_task",
                    taskIds: [NodeId.make("task:question")],
                    childThreadId: ThreadId.make("thread:question-child"),
                  },
                  outcome: "updated",
                  summary,
                }
              : { source: { kind: "command" }, outcome: "completed", summary };
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("notice-wake"),
            threadId,
            messageId,
            text,
            notification,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
        }
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, steers ? [text] : []);
        assert.lengthOf(started, 1);
        assert.equal(
          after.runs.some((run) => run.status === "queued"),
          !steers,
        );
        const message = after.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.notification, notification);
        if (steers) assert.equal(message?.runId, started[0]?.runId);
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { name: "timed", snoozedUntil: "2099-07-25T09:00:00.000Z", noted: false },
  { name: "indefinite", snoozedUntil: INDEFINITE_SNOOZE_UNTIL, noted: true },
])(
  "a pull request wake tells the agent its thread stays snoozed only with no end ($name)",
  ({ name, snoozedUntil, noted }) =>
    Effect.gen(function* () {
      const { cwd, started, layer } = yield* nextTurnSelectionHarness(`snoozed-wake-${name}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread:snoozed-wake-${name}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make(`project:snoozed-wake-${name}`),
          title: "Watch the PR",
          modelSelection: runSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("snooze"),
          threadId,
          snoozedUntil,
        });
        const text = "Pull request #7 has a conflict";
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("wake"),
          threadId,
          messageId: MessageId.make("message:wake"),
          text,
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "example/repo",
                number: 7,
                watchStartedAt: "2026-07-24T09:00:00.000Z",
                headSha: null,
              },
            },
            outcome: "failed",
            summary: "#7: merge conflict",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        assert.equal(started[0]?.message.text, noted ? `${text}\n\n${SNOOZED_WAKE_NOTE}` : text);
        const { thread, messages } = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(thread.snoozedUntil);
        assert.equal(messages.at(-1)?.text, text);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("sends a selected held message once and preserves the remaining queue order", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("send-held-message");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* Effect.forEach(["queued-first", "selected", "queued-last"], (text) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const before = yield* orchestrator.getThreadProjection(threadId);
      const selected = before.runs.find(
        (run) => run.userMessageId === MessageId.make("message:selected"),
      )!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      // Restart recovery cancels the active run and holds every queued message.
      yield* sink.write({
        events: [
          ...before.runs.map((run) => ({
            id: EventId.make(`restart:${run.id}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              run.status === "queued"
                ? { ...run, queueHeld: true }
                : { ...run, status: "cancelled" as const, completedAt: now },
          })),
          ...before.providerTurns.map((turn) => ({
            id: EventId.make(`restart:${turn.id}`),
            type: "provider-turn.updated" as const,
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "cancelled" as const, completedAt: now },
          })),
        ],
      });
      const command = {
        type: "queued-run.start" as const,
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: selected.id,
      };
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === selected.id)?.status, "running");
      assert.deepEqual(
        started.map((input) => input.message.text),
        ["first", "selected"],
      );
      assert.equal(started[1]?.runId, selected.id);
      assert.equal(started[1]?.message.messageId, selected.userMessageId);
      assert.deepEqual(started[1]?.modelSelection, runSelection);
      assert.deepEqual(steered, []);
      assert.lengthOf(
        after.messages.filter((message) => message.id === selected.userMessageId),
        1,
      );
      assert.deepEqual(
        after.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:queued-first"), MessageId.make("message:queued-last")],
      );
      assert.isFalse(after.runs.some((run) => run.status === "queued" && run.queueHeld));
      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("send-selected-again"),
        })
        .pipe(Effect.flip);
      assert.equal(duplicate._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(
  (["preparing", "starting", "running"] as const).flatMap((status) =>
    [false, true].map((direct) => ({ status, direct })),
  ),
)("delivers a deferred steer for a $status run (direct: $direct)", ({ status, direct }) =>
  Effect.gen(function* () {
    const restarting = status === "starting" && !direct;
    const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
      `deferred-steer-${status}-${direct}`,
      restarting,
      !restarting,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const turn = before.providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("setup-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("setup-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      if (status === "preparing" && !direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("edited-steer"),
          threadId,
          messageId: MessageId.make("message:edited-steer"),
          text: "edit this steer",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const edited = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:edited-steer"),
        )!;
        assert.equal(edited.steerWhenReadyRunId, run.id);
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-steer-to-compact"),
          modelSelection: composerSelection,
          threadId,
          runId: edited.id,
          text: "/compact",
        });
        const compact = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === edited.id,
        )!;
        assert.isUndefined(compact.steerWhenReadyRunId);
        assert.deepEqual(compact.modelSelection, composerSelection);
        assert.equal(compact.queuePosition, edited.queuePosition);
      }
      if (direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("earlier-queue"),
          threadId,
          messageId: MessageId.make("message:earlier-queue"),
          text: "earlier queued selection",
          modelSelection: composerSelection,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:steer-after-setup"),
        text: "steer after setup",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(direct ? { deliveryIntent: "steer" as const } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make("message:steer-after-setup"),
      )!;
      assert.deepEqual(
        queued.modelSelection,
        status === "preparing" && !direct ? composerSelection : runSelection,
      );
      for (const text of ["/compact", "/logout"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queue-${text}`),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote-${text}`),
          threadId,
          queuedRunId: maintenance.id,
          targetRunId: run.id,
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(queuedRunsInDeliveryOrder(projection)[0]?.id, maintenance.id);
      }
      const command = {
        type: "queued-message.promote-to-steer" as const,
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: run.id,
      };
      if (!direct) {
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
      }
      let secondQueuedId: typeof queued.id | undefined;
      if (restarting) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        secondQueuedId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:second"),
        )!.id;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("promote-second"),
          queuedRunId: secondQueuedId,
        });
      }
      const secondReDeferred = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const secondPromoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* worker.drain();
      assert.deepEqual(steered, []);
      const promoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("ready-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
      yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
      yield* Fiber.join(promoted);
      if (restarting) yield* Fiber.join(secondReDeferred);
      yield* worker.drain();
      if (restarting) {
        yield* Fiber.join(secondPromoted);
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "steer after setup", "second steer"],
        );
      } else {
        assert.deepEqual(steered, ["steer after setup"]);
        assert.lengthOf(started, 1);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === queued.userMessageId)?.runId,
        run.id,
      );
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("force sends multiple queued messages and can force send a requeued message again", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "multiple-promoted-messages",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queue = (text: string, commandId: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      for (const text of ["one", "two", "remaining"]) yield* queue(text, `queue-${text}`);
      const promote = Effect.fn("test.promote")(function* (text: string, commandId: string) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find(
          (run) =>
            run.status === "queued" && run.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(commandId),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
      });
      yield* promote("one", "promote-one");
      yield* promote("two", "promote-two");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two"]);

      // The completion-race fallback redispatches the same message into the queue.
      yield* queue("one", "requeue-one");
      const requeued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "message:one",
        )?.status,
        "pending",
      );
      yield* promote("one", "promote-one-again");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two", "one"]);
      assert.lengthOf(started, 1);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        final.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:remaining")],
      );
      for (const text of ["one", "two"]) {
        const items = final.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === `message:${text}`,
        );
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.status, "completed");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a message queued when send now races with a running turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("send-queued-race");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.status === "queued")!;
      const error = yield* orchestrator
        .dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("send-now"),
          threadId,
          runId: queued.id,
        })
        .pipe(Effect.flip);
      yield* worker.drain();
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(started.length, 1);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.runs, before.runs);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #19210 a provider that can restart the turn must still steer, since restarting ends its native subagents
it.effect(
  "steers a changed turn-scoped selection into a running turn the provider could restart",
  () =>
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-selection-change", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const steer = (id: string, selection: ModelSelection) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.andThen(worker.drain()));

        yield* steer("steer-changed", composerSelection);
        const changed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed"]);
        assert.equal(started.length, 1);
        assert.lengthOf(changed.attempts, 1);
        assert.equal(changed.runs[0]?.status, "running");
        assert.deepEqual(changed.runs[0]?.modelSelection, runSelection);
        assert.deepEqual(changed.thread.modelSelection, composerSelection);

        yield* steer("steer-reverted", runSelection);
        const reverted = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted"]);
        assert.lengthOf(reverted.attempts, 1);
        assert.deepEqual(reverted.thread.modelSelection, runSelection);

        const otherSelection = {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "other",
        };
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("switched-away"),
              type: "thread.provider-switched",
              threadId,
              providerInstanceId: otherSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...reverted.thread,
                providerInstanceId: otherSelection.instanceId,
                modelSelection: otherSelection,
              },
            },
          ],
        });
        yield* steer("steer-back", runSelection);
        const back = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted", "steer-back"]);
        // The adapter gets each steer's selection so it can switch the live turn, and back.
        assert.deepEqual(steeredSelections, [composerSelection, runSelection, runSelection]);
        assert.equal(back.thread.providerInstanceId, instanceId);
        assert.deepEqual(back.thread.modelSelection, runSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("restarts the turn for an image when native steering takes text only", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-text-only-attachment",
      true,
      true,
      Effect.void,
      false,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const originalStart = before.runs[0]!.startedAt;
      assert.isNotNull(originalStart);
      yield* TestClock.adjust("10 seconds");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-image"),
        threadId,
        messageId: MessageId.make("message:steer-image"),
        text: "look at this",
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("steer-image"),
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.id, before.runs[0]?.id);
      assert.deepEqual(after.runs[0]?.startedAt, originalStart);
      assert.equal(after.attempts[0]?.status, "superseded");
      const restartedAt = yield* DateTime.now;
      assert.deepEqual(after.attempts[1]?.startedAt, restartedAt);
      assert.deepEqual(
        after.nodes.find((node) => node.id === after.runs[0]?.rootNodeId)?.startedAt,
        restartedAt,
      );
      assert.deepEqual(steered, []);
      assert.deepEqual(
        started.map((turn) => [turn.message.text, turn.message.attachments.length]),
        [
          ["first", 0],
          ["look at this", 1],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["complete", "stop-before-end"] as const)(
  "starts a steer that missed the turn in its place, unless Stop came first: %s",
  (timing) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-selection-follow-up-${timing}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "late steer",
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued-later"),
          threadId,
          messageId: MessageId.make("message:queued-later"),
          text: "queued later",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        if (timing === "stop-before-end") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        if (timing === "stop-before-end") {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs
            .filter((run) => run.status === "queued")
            .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
          assert.deepEqual(
            queued.map((run) => [run.userMessageId, run.queueHeld === true]),
            [[MessageId.make("message:queued-later"), true]],
          );
          assert.lengthOf(steerNotices(yield* orchestrator.getThreadProjection(threadId)), 1);
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.equal(started.length, 1, "a late steer failure restarted the stopped thread");
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
        const message = projection.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
        );
        assert.equal(message?.runId, started[1]!.runId);
        assert.isAbove(
          message!.ordinal,
          Math.max(
            ...projection.turnItems
              .filter((item) => item.runId === first.runId)
              .map((item) => item.ordinal),
          ),
        );
      }).pipe(Effect.provide(layer));
    }),
);

const declinedSteerTimings = [
  "complete",
  "stop-before-decline",
  "stop-after-decline",
  "queued-model",
  "two-steers",
] as const;

it.effect.each(declinedSteerTimings)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-declined-${timing}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const stop = orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie);
        if (timing === "stop-before-decline") beforeDecline = stop;
        const steerSelection = { ...runSelection, model: "steer-model" };
        if (timing === "queued-model") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queued-model"),
            threadId,
            messageId: MessageId.make("message:queued-model"),
            text: "already queued",
            attachments: [],
            modelSelection: composerSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          beforeDecline = Effect.forEach(["queued-later", "steer-later", "queued-last"], (id) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              dispatchMode:
                id === "steer-later"
                  ? { type: "steer_active", targetRunId: first.runId }
                  : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            }),
          ).pipe(Effect.asVoid, Effect.orDie);
        }
        if (timing === "two-steers") {
          // The second steer arrives before the first is declined.
          beforeDecline = orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer-second"),
              threadId,
              messageId: MessageId.make("message:steer-second"),
              text: "second",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.andThen(Effect.sync(() => (beforeDecline = Effect.void))),
              Effect.asVoid,
              Effect.orDie,
            );
        }
        const messageId = MessageId.make("message:declined");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "follow up",
          attachments: [],
          ...(timing === "queued-model" ? { modelSelection: steerSelection } : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (run) => run.userMessageId === messageId && run.id !== first.runId,
        );
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("steer"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.equal(started.length, 1);
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steerNotices(after), [
            'The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "follow up"',
          ]);
          assert.equal(
            after.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === messageId,
            )?.status,
            "cancelled",
          );
          assert.equal(started.length, 1);
          return;
        }
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.userMessageId, messageId);
        if (timing === "queued-model") {
          assert.deepEqual(queued?.modelSelection, steerSelection);
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [
              MessageId.make("message:queued-model"),
              messageId,
              MessageId.make("message:queued-later"),
              MessageId.make("message:steer-later"),
              MessageId.make("message:queued-last"),
            ],
          );
          return;
        }
        if (timing === "two-steers") {
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [messageId, MessageId.make("message:steer-second")],
          );
          return;
        }
        if (timing === "stop-after-decline") {
          yield* stop;
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queued?.id)?.queueHeld, true);
          assert.equal(started.length, 1);
          return;
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = pending.providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        assert.equal(started[1]?.runId, queued?.id);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("an agent's reworded message keeps the context a person attached to it", () =>
  Effect.gen(function* () {
    const { layer, startFirstTurn } = yield* nextTurnSelectionHarness("reworded-context");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const terminal = (id: string) =>
        ({
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make(id),
          label: id,
          terminalId: id,
          terminalLabel: id,
          lineStart: 1,
          lineEnd: 1,
          text: `${id} failed`,
        }) as const;
      const build = "[build](t3-context://v1/terminal/build)";
      const tests = "[tests](t3-context://v1/terminal/tests)";
      const messageId = MessageId.make("waiting");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:waiting"),
        threadId,
        messageId,
        text: `Fix ${build} and ${tests}, then ${build} again`,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: { version: 1, records: ["build", "tests", "removed"].map(terminal) },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      const edit = Effect.fnUntraced(function* (text: string, keepContextLinks: boolean) {
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`edit:${text}:${keepContextLinks}`),
          threadId,
          runId: queued.id,
          text,
          ...(keepContextLinks ? { keepContextLinks } : {}),
        });
        const { messages } = yield* orchestrator.getThreadProjection(threadId);
        return messages.find((message) => message.id === messageId)!.text;
      });
      assert.equal(yield* edit("Run the tests", true), `Run the tests\n\n${build} ${tests}`);
      assert.equal(yield* edit(`Fix ${tests} first`, true), `Fix ${tests} first\n\n${build}`);
      assert.equal(yield* edit(`${build}, then ${tests}`, true), `${build}, then ${tests}`);
      // A person's edit removes the links it leaves out.
      assert.equal(yield* edit(`Only ${build}`, false), `Only ${build}`);
      // Compaction runs only when the command is the whole text.
      assert.equal(yield* edit("/compact", true), "/compact");
    }).pipe(Effect.provide(layer));
  }),
);

// The user acts on the queue while the provider still holds a steer that it then declines.
it.effect.each([
  { name: "newer-message", expected: ["one", "two", "three"] },
  { name: "reordered", expected: ["three", "one", "two", "four"] },
  { name: "promoted-command", expected: ["/help", "one", "two"] },
  { name: "ordinary-steer", expected: ["one", "steer", "three", "two"] },
] as const)("returns a declined steer to its place in the queue: $name", ({ name, expected }) =>
  Effect.gen(function* () {
    let whileInFlight: Effect.Effect<unknown, Orchestrator.OrchestratorV2Error> = Effect.void;
    const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `declined-place-${name}`,
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Effect.suspend(() => {
          const actions = whileInFlight;
          whileInFlight = Effect.void;
          return actions;
        }).pipe(
          Effect.orDie,
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
              }),
            ),
          ),
        ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const targetRunId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      const send = (text: string, steer = false) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${text}`),
          threadId,
          messageId: MessageId.make(text),
          text,
          attachments: [],
          dispatchMode: steer
            ? { type: "steer_active", targetRunId }
            : { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      const runOf = (text: string) =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === text)!.id));
      const promote = Effect.fnUntraced(function* (text: string) {
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote:${text}`),
          threadId,
          queuedRunId: yield* runOf(text),
          targetRunId,
        });
      });
      const moveBefore = Effect.fnUntraced(function* (text: string, before: string) {
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make(`move:${text}`),
          threadId,
          runId: yield* runOf(text),
          beforeRunId: yield* runOf(before),
        });
      });
      yield* send("one");
      if (name === "ordinary-steer") {
        whileInFlight = send("two").pipe(
          Effect.andThen(send("three")),
          Effect.andThen(moveBefore("three", "two")),
        );
        yield* send("steer", true);
      } else {
        yield* send("two");
        if (name === "newer-message") {
          whileInFlight = promote("one").pipe(Effect.andThen(send("three")));
          yield* promote("two");
        } else if (name === "reordered") {
          yield* send("three");
          yield* send("four");
          whileInFlight = moveBefore("three", "one");
          yield* promote("two");
        } else {
          yield* send("/help");
          whileInFlight = promote("/help");
          yield* promote("one");
        }
      }
      yield* worker.drain();
      assert.deepEqual(
        queuedRunsInDeliveryOrder(yield* orchestrator.getThreadProjection(threadId)).map((run) =>
          String(run.userMessageId),
        ),
        [...expected],
      );
    }).pipe(Effect.provide(layer));
  }),
);

const steerNotices = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "system_notice" && item.title === "Steer delivery not confirmed"
      ? [item.message]
      : [],
  );

it.effect.each([
  { ending: "Stop", expected: "Stop ended its turn" },
  { ending: "the provider", expected: "its turn ended" },
] as const)(
  "tells the sending thread when $ending drops its unread steer",
  ({ ending, expected }) =>
    Effect.gen(function* () {
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-tells-sender-${ending.replaceAll(" ", "-")}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const target = yield* orchestrator.getThreadProjection(threadId);
        const senderThreadId = ThreadId.make(`${threadId}:sender`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-sender"),
          threadId: senderThreadId,
          projectId: target.thread.projectId,
          title: "Sender",
          modelSelection: runSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: target.thread.worktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        const steer = (id: string, sender: ThreadId | undefined) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: `Review the ${id}`,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: sender === undefined ? "user" : "agent",
            creationSource: sender === undefined ? "web" : "mcp",
            ...(sender === undefined ? {} : { senderThreadId: sender }),
          });
        yield* steer("auth module", senderThreadId);
        yield* steer("read module", senderThreadId);
        yield* steer("user steer", undefined);
        yield* worker.drain();
        const steers = (yield* orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "user_message" && item.inputIntent === "steer",
        );
        assert.lengthOf(steers, 3);
        for (const item of steers) {
          if (item.type !== "user_message" || item.messageId === "message:read module") continue;
          yield* Queue.offer(events, {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...item,
              status: ending === "Stop" ? "pending" : "cancelled",
              startedAt: null,
              completedAt: null,
            },
          });
        }
        const told = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.created" && event.threadId === senderThreadId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        if (ending === "Stop") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
          yield* worker.drain();
        } else {
          const turn = target.providerTurns[0]!;
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "cancelled", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status: "cancelled",
            failure: null,
            threadDisposition: "reusable",
          });
        }
        yield* Fiber.join(told);
        const sender = yield* orchestrator.getThreadProjection(senderThreadId);
        assert.deepEqual(
          sender.messages.map((message) => message.text),
          [
            `Your steer to thread ${threadId} may not have been delivered: ${expected} before the agent confirmed reading it, though the agent may already have acted on it. Read that thread with t3_thread_read before you send it again with t3_thread_send: "Review the auth module"`,
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { stop: "Stop on a working parent", parentEnds: false, wakes: false },
  { stop: "Stop on an idle parent", parentEnds: true, wakes: false },
  { stop: "an interrupt of the parent, then of the child", parentEnds: false, wakes: false },
  { stop: "Stop on the parent, then archiving the child", parentEnds: false, wakes: false },
  { stop: "Stop on the child alone", parentEnds: true, wakes: true },
] as const)("a steer dropped by $stop wakes the parent: $wakes", ({ stop, parentEnds, wakes }) =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `dropped-steer-${stop.replaceAll(/[ ,]+/g, "-")}`,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const saw = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const parentThreadId = yield* startFirstTurn;
      const parentTurn = started[0]!;
      const childRunning = yield* saw(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId !== parentThreadId &&
          event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentTurn.runId,
        parentNodeId: parentTurn.rootNodeId,
        task: "child task",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "settled_only",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
        .childThreadId!;
      yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        childThreadId,
        Effect.void,
      );
      const childRunId = started[1]!.runId;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-child"),
        threadId: childThreadId,
        messageId: MessageId.make("message:steer-child"),
        text: "Review the auth module",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: childRunId },
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: parentThreadId,
      });
      yield* worker.drain();
      const steer = (yield* orchestrator.getThreadProjection(childThreadId)).turnItems.find(
        (item) => item.type === "user_message" && item.inputIntent === "steer",
      )!;
      const unread = yield* saw(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.id === steer.id &&
          event.payload.status === "pending",
      );
      yield* Queue.offer(events, {
        type: "turn_item.updated",
        driver,
        turnItem: { ...steer, status: "pending", startedAt: null, completedAt: null },
      });
      yield* Fiber.join(unread);

      if (parentEnds) {
        const ended = yield* saw(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentTurn.runId &&
            event.payload.status === "completed",
        );
        const turn = (yield* orchestrator.getThreadProjection(parentThreadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: parentTurn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(ended);
        yield* worker.drain();
      }

      // The parent's task settles after the notice would have been sent.
      const taskSettled = yield* saw(
        (event) =>
          event.type === "subagent.updated" &&
          event.threadId === parentThreadId &&
          (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
      );
      if (stop === "an interrupt of the parent, then of the child") {
        for (const [threadId, runId] of [
          [parentThreadId, parentTurn.runId],
          [childThreadId, childRunId],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`interrupt:${threadId}`),
            threadId,
            runId,
          });
        }
      } else {
        // This harness has no worker for the Stop that follows the tasks, so the child gets its own.
        if (!wakes) {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-parent"),
            threadId: parentThreadId,
            stopDelegatedTasks: false,
          });
        }
        yield* orchestrator.dispatch({
          type:
            stop === "Stop on the parent, then archiving the child"
              ? "thread.archive"
              : "thread.stop",
          commandId: CommandId.make("end-child"),
          threadId: childThreadId,
        });
      }
      yield* worker.drain();
      yield* Fiber.join(taskSettled);
      yield* worker.drain();

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.lengthOf(
        parent.messages.filter((message) => message.text.startsWith("Your steer to thread")),
        wakes ? 1 : 0,
      );
      if (!wakes) assert.lengthOf(parent.runs, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  "fails",
  "is force-stopped",
  "is stopped",
  "is stopped and the next send is already queued",
  "is interrupted by the provider",
  "is cancelled by the provider",
] as const)(
  "a steer the provider never answers does not block the next send once its run %s",
  (ending) =>
    Effect.gen(function* () {
      const steerReached = yield* Deferred.make<void>();
      const stopsNormally = ending.startsWith("is stopped");
      const queuesNext = ending === "is stopped and the next send is already queued";
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-unanswered-${ending.replaceAll(" ", "-")}`,
        false,
        true,
        stopsNormally ? Effect.void : Effect.never,
        true,
        undefined,
        () => Deferred.succeed(steerReached, undefined).pipe(Effect.andThen(Effect.never)),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const send = (
          id: string,
          dispatchMode: Extract<
            OrchestrationV2Command,
            { readonly type: "message.dispatch" }
          >["dispatchMode"],
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            dispatchMode,
            createdBy: "user",
            creationSource: "web",
          });
        yield* send("steer", { type: "steer_active", targetRunId: first.runId });
        yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(steerReached);

        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              ["failed", "interrupted", "cancelled"].includes(event.payload.status),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        if (ending === "fails" || ending.endsWith("by the provider")) {
          const failed = ending === "fails";
          const status = ending === "is cancelled by the provider" ? "cancelled" : "interrupted";
          if (status === "interrupted" && !failed) {
            const steer = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
              (item) =>
                item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
            )!;
            yield* Queue.offer(events, {
              type: "turn_item.updated",
              driver,
              turnItem: { ...steer, status: "pending", startedAt: null, completedAt: null },
            });
          }
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              ...turn,
              status: failed ? "failed" : status,
              completedAt: yield* DateTime.now,
            },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            ...(failed
              ? {
                  status: "failed" as const,
                  failure: {
                    class: "provider_error" as const,
                    code: null,
                    retryable: null,
                    message: "Provider disconnected.",
                  },
                  failureItemOrdinal: 100,
                }
              : { status, failure: null }),
            threadDisposition: "reusable",
          });
        } else {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
          if (queuesNext) yield* send("next", { type: "queue_after_active" });
          if (stopsNormally) {
            // The interrupt overtakes the steer that still holds the first drain.
            yield* worker.runOnce();
          } else {
            yield* orchestrator.dispatch({
              type: "thread.background-work.settle",
              commandId: CommandId.make("stop:settled"),
              threadId,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
            });
          }
        }
        yield* Fiber.join(settled);
        assert.deepEqual(
          (yield* outbox.listByCommandId(CommandId.make("steer"))).map((effect) => [
            effect.request.type,
            effect.status,
          ]),
          [["provider-turn.steer", "cancelled"]],
        );
        // The hung interrupt of the force stop still holds this harness's worker.
        if (ending === "is force-stopped") return;
        const nextRunning = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.id !== turn.id,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        // Without a Stop, a steer reported unread is still owed to the agent and runs next itself.
        const requeuesSteer = ending === "is interrupted by the provider";
        if (!requeuesSteer && !queuesNext) yield* send("next", { type: "start_immediately" });
        yield* worker.drain();
        if (requeuesSteer || queuesNext) {
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
        }
        yield* Fiber.join(nextRunning);
        assert.deepEqual(
          started.map((turn) => turn.message.messageId),
          [
            MessageId.make("message:first"),
            MessageId.make(requeuesSteer ? "message:steer" : "message:next"),
          ],
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(
          after.checkpoints.some((checkpoint) => checkpoint.runId === first.runId),
          "the ended run lost its checkpoint",
        );
        // The requeued steer runs; every other one is reported once, never resent.
        assert.deepEqual(
          steerNotices(after),
          requeuesSteer
            ? []
            : [
                `The agent did not confirm reading your steer before ${stopsNormally ? "Stop" : "its turn ended"}. It may not have been delivered. Resend it if needed: "steer"`,
              ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  "never answers",
  "never answers and reports it unread",
  "never answers and reports it read",
  "accepts it late",
  "rejects it late",
  "rejects it late after reporting it unconfirmed",
] as const)("a run that completes while the provider %s keeps the thread moving", (answer) =>
  Effect.gen(function* () {
    const steerReached = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<void, ProviderAdapter.ProviderAdapterV2Error>();
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `steering-completed-${answer.replaceAll(" ", "-")}`,
      false,
      true,
      Effect.void,
      true,
      undefined,
      () => Deferred.succeed(steerReached, undefined).pipe(Effect.andThen(Deferred.await(reply))),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const send = (
        id: string,
        dispatchMode: Extract<
          OrchestrationV2Command,
          { readonly type: "message.dispatch" }
        >["dispatchMode"],
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          dispatchMode,
          createdBy: "user",
          creationSource: "web",
        });
      const steerStatus = outbox
        .listByCommandId(CommandId.make("steer"))
        .pipe(Effect.map((effects) => effects.map((effect) => effect.status)));
      yield* send("steer", { type: "steer_active", targetRunId: first.runId });
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerReached);

      const before = yield* orchestrator.getThreadProjection(threadId);
      const turn = before.providerTurns[0]!;
      if (answer.startsWith("never answers and")) {
        const steer = before.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
        )!;
        yield* Queue.offer(events, {
          type: "turn_item.updated",
          driver,
          turnItem: { ...steer, status: "pending", completedAt: null },
        });
        if (answer === "never answers and reports it read") {
          yield* TestClock.adjust("1 second");
          const readAt = yield* DateTime.now;
          yield* Queue.offer(events, {
            type: "turn_item.updated",
            driver,
            turnItem: { ...steer, completedAt: readAt, updatedAt: readAt },
          });
        }
      }
      const reportsUnconfirmed = answer === "rejects it late after reporting it unconfirmed";
      if (reportsUnconfirmed) {
        const steer = {
          type: "steer.updated",
          driver,
          threadId,
          runId: first.runId,
          messageId: MessageId.make("message:steer"),
        } as const;
        yield* Queue.offer(events, { ...steer, status: "pending" });
        yield* Queue.offer(events, { ...steer, status: "cancelled", unconfirmed: true });
      }
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const captured = yield* watch(
        (event) => event.type === "checkpoint.captured" && event.payload.runId === first.runId,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      yield* TestClock.adjust("29 seconds");
      assert.deepEqual(
        yield* steerStatus,
        ["running"],
        "a steer that can still be answered was cancelled",
      );
      if (answer === "accepts it late") yield* Deferred.succeed(reply, undefined);
      else if (answer.startsWith("rejects it late")) {
        yield* Deferred.fail(
          reply,
          new ProviderAdapter.ProviderAdapterSteerRunError({
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            cause: "turn already completed",
          }),
        );
      } else yield* TestClock.adjust("1 second");
      yield* Fiber.join(draining);
      yield* worker.drain();
      yield* Fiber.join(captured);
      yield* send("next", { type: "queue_after_active" });
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      const requeued =
        answer === "rejects it late" || answer === "never answers and reports it unread";
      assert.deepEqual(yield* steerStatus, [
        answer.startsWith("never answers") ? "cancelled" : "succeeded",
      ]);
      assert.deepEqual(
        started.map((input) => input.message.text),
        ["first", requeued ? "steer" : "next"],
      );
      assert.deepEqual(steered, ["steer"]);
      assert.deepEqual(
        steerNotices(yield* orchestrator.getThreadProjection(threadId)),
        answer === "never answers" || reportsUnconfirmed
          ? [
              'The agent did not confirm reading your steer before its turn ended. It may not have been delivered. Resend it if needed: "steer"',
            ]
          : [],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["the run completes", "a server restart follows", "a week passes"] as const)(
  "a steer given up after every attempt failed is reported once when %s",
  (ending) =>
    Effect.gen(function* () {
      const attempts: string[] = [];
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-given-up-${ending.replaceAll(" ", "-")}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.sync(() => attempts.push(turn.message.text)).pipe(
            Effect.andThen(
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                cause: "connection reset",
              }),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("2 seconds");
        }
        assert.deepEqual(
          (yield* outbox.listByCommandId(CommandId.make("steer"))).map((effect) => effect.status),
          ["failed"],
        );

        if (ending === "the run completes") {
          const captured = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "checkpoint.captured" && event.payload.runId === first.runId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(completed);
          yield* worker.drain();
          yield* Fiber.join(captured);
          yield* orchestrator.resumeQueuedRuns;
        } else {
          yield* recovery.reconcile("startup");
          // Failed effects are kept for good, so an update must not report years of them.
          if (ending === "a week passes") yield* TestClock.adjust("8 days");
        }
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        yield* worker.drain();

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          steerNotices(after),
          ending === "a week passes"
            ? []
            : [
                'The agent did not confirm reading your steer before its turn ended. It may not have been delivered. Resend it if needed: "steer"',
              ],
        );
        assert.isFalse(started.some((turn) => turn.message.messageId === "message:steer"));
        assert.lengthOf(attempts, 5);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("reports a steer that a server restart cut before the provider answered", () =>
  Effect.gen(function* () {
    const steerReached = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-unanswered-restart",
      false,
      true,
      Effect.void,
      true,
      undefined,
      () => Deferred.succeed(steerReached, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "steer",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerReached);
      yield* recovery.reconcile("startup");
      // Each start repeats the recovery; the steer is reported once and never sent again.
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steerNotices(after), [
        'The agent did not confirm reading your steer before its turn ended. It may not have been delivered. Resend it if needed: "steer"',
      ]);
      assert.isFalse(after.runs.some((run) => run.status === "queued"));
      assert.deepEqual(steered, ["steer"]);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #41509 a declined steer of a delegated completion wake must still queue the wake
it.effect("queues a delegated completion wake whose steer the provider declined", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-declined-delegated-completion",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
          }),
        ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:declined-wake");
      const taskId = NodeId.make("task:declined-wake");
      const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === first.runId,
      )!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:declined-wake:cohort"),
            type: "run.updated",
            threadId,
            runId: first.runId,
            occurredAt: now,
            payload: {
              ...parentRun,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds: [taskId] },
              },
            },
          },
          {
            id: EventId.make("event:declined-wake:task"),
            type: "subagent.updated",
            threadId,
            runId: first.runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId,
              runId: first.runId,
              parentNodeId: first.rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Do background work",
              title: "Background test",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "claimed", observedByRunId: null },
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wake"),
        threadId,
        messageId,
        text: "Delegated task completed",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("wake"),
      );
      assert.deepEqual(
        effects.map((effect) => [effect.request.type, effect.status]),
        [["provider-turn.steer", "succeeded"]],
        "the declined steer's queue fallback was rejected",
      );
      const pending = yield* orchestrator.getThreadProjection(threadId);
      const queued = pending.runs.find(
        (run) => run.userMessageId === messageId && run.id !== first.runId,
      );
      assert.equal(queued?.status, "queued");

      const turn = pending.providerTurns[0]!;
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.equal(started[1]?.message.messageId, messageId, "the parent was never woken");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "re-delivers a delegated completion whose queued steer the provider dropped on reconnect",
  () =>
    Effect.gen(function* () {
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steering-declined-delegated-completion",
        false,
        true,
        Effect.void,
        true,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // Two sibling tasks finish one after another; each wake is steered and accepted on its own.
        const wakes = [1, 2].map((generation) => ({
          generation,
          messageId: MessageId.make(`message:dropped-wake-${generation}`),
          taskId: NodeId.make(`task:dropped-wake-${generation}`),
        }));
        const taskIds = wakes.map((wake) => wake.taskId);
        for (const { generation, messageId, taskId } of wakes) {
          const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.id === first.runId,
          )!;
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make(`event:dropped-wake:cohort-${generation}`),
                type: "run.updated",
                threadId,
                runId: first.runId,
                occurredAt: now,
                payload: {
                  ...parentRun,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: generation + 1,
                    delivery: { generation, messageId, taskIds: [taskId] },
                  },
                },
              },
              {
                id: EventId.make(`event:dropped-wake:task-${generation}`),
                type: "subagent.updated",
                threadId,
                runId: first.runId,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId,
                  runId: first.runId,
                  parentNodeId: first.rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Do background work",
                  title: "Background test",
                  model: null,
                  completionWake: "always",
                  completionDelivery: { state: "claimed", observedByRunId: null },
                  status: "completed",
                  result: "done",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`wake-${generation}`),
            threadId,
            messageId,
            text: "Delegated task completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { parentRunId: first.runId, generation, taskIds: [taskId] },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
        }
        // Claude acknowledged the steer as queued only, then the connection closed before it started.
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        for (const { messageId } of wakes) {
          yield* Queue.offer(events, {
            type: "steer.updated",
            driver,
            threadId,
            runId: first.runId,
            messageId,
            status: "cancelled",
          });
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "interrupted",
          failure: null,
          threadDisposition: "broken",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        for (const taskId of taskIds) {
          assert.notEqual(
            after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
            "delivered",
            "a steer the provider never started is recorded as delivered",
          );
        }
        // The replacement wake runs and completes; the dropped wake must not be replaced again.
        const replacement = after.runs.find((run) => run.id === first.runId)?.delegatedCompletion
          ?.delivery;
        assert.equal(replacement?.generation, 3);
        assert.sameMembers([...(replacement?.taskIds ?? [])], taskIds);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("replacement-wake"),
          threadId,
          messageId: replacement!.messageId,
          text: "Delegated task completed",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: first.runId,
            generation: replacement!.generation,
            taskIds: replacement!.taskIds,
          },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        const second = started[1]!;
        assert.equal(second.message.messageId, replacement!.messageId);
        const completeTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            const now = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
                ordinal: turn.providerTurnOrdinal,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          });
        const queueMessage = (id: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        const runSettled = (match: (run: OrchestrationV2Run) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter((event) => event.type === "run.updated" && match(event.payload)),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* queueMessage("message:after-replacement");
        yield* queueMessage("message:sentinel");
        const replacementDone = yield* runSettled(
          (run) => run.id === second.runId && run.status === "completed",
        );
        yield* completeTurn(second);
        yield* Fiber.join(replacementDone);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        const next = started[2]!;
        assert.equal(next.message.messageId, MessageId.make("message:after-replacement"));
        // Reactions run in event order, so the sentinel leaves the queue only after the reaction
        // to the replacement settling the parent run has finished.
        const sentinelDequeued = yield* runSettled(
          (run) =>
            run.userMessageId === MessageId.make("message:sentinel") && run.status !== "queued",
        );
        const nextDone = yield* runSettled(
          (run) => run.id === next.runId && run.status === "completed",
        );
        yield* completeTurn(next);
        yield* Fiber.join(nextDone);
        // The worker runs the ended turn's effects before its reaction moves the queue.
        yield* worker.drain();
        yield* Fiber.join(sentinelDequeued);
        const final = yield* orchestrator.getThreadProjection(threadId);
        for (const taskId of taskIds) {
          assert.equal(
            final.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
            "delivered",
          );
        }
        assert.deepEqual(final.runs.find((run) => run.id === first.runId)?.delegatedCompletion, {
          disposition: "open",
          nextGeneration: 4,
          delivery: null,
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "keeps a delegated wake undelivered when its acceptance lands after the turn dropped it",
  () =>
    Effect.gen(function* () {
      const steerReturns = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "late-delegated-wake-acceptance",
        false,
        true,
        Effect.void,
        true,
        undefined,
        () => Deferred.await(steerReturns),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const messageId = MessageId.make("message:late-accept-wake");
        const taskId = NodeId.make("task:late-accept-wake");
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === first.runId,
        )!;
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:late-accept-wake:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("event:late-accept-wake:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("late-accept-wake"),
          threadId,
          messageId,
          text: "Delegated task completed",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
          createdBy: "agent",
          creationSource: "server",
        });
        // The steer is still being offered while the provider queues it, drops it and ends the turn.
        const steering = yield* worker.drain().pipe(Effect.forkScoped);
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "steer.updated",
          driver,
          threadId,
          runId: first.runId,
          messageId,
          status: "cancelled",
        });
        const ended = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "interrupted",
          failure: null,
          threadDisposition: "broken",
        });
        yield* Fiber.join(ended);
        yield* Deferred.succeed(steerReturns, undefined);
        yield* Fiber.join(steering);
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.equal(
          after.runs.find((run) => run.id === first.runId)?.delegatedCompletion?.delivery
            ?.messageId,
          messageId,
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("does not re-deliver a queued delegated wake that Stop dropped", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "stop-drops-delegated-wake",
      false,
      true,
      Effect.void,
      true,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const parent = started[0]!;
      const runSettled = (match: (run: OrchestrationV2Run) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === "run.updated" && match(event.payload)),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const endTurn = (
        turn: ProviderAdapter.ProviderAdapterV2TurnInput,
        status: "completed" | "interrupted",
      ) =>
        Effect.gen(function* () {
          const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
          const now = yield* DateTime.now;
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: now,
            },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            runOrdinal: turn.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        });
      const queueMessage = (id: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      // The parent's turn ends while its delegated task keeps running.
      const parentDone = yield* runSettled(
        (run) => run.id === parent.runId && run.status === "completed",
      );
      yield* endTurn(parent, "completed");
      yield* Fiber.join(parentDone);
      yield* worker.drain();
      // The user's next run is active when the task finishes, so the wake is steered into it.
      const userTurnRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.runAttemptId !== parent.attemptId,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* queueMessage("message:user-run");
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(userTurnRunning);
      const userRun = started[1]!;
      assert.equal(userRun.message.messageId, MessageId.make("message:user-run"));
      const messageId = MessageId.make("message:stopped-wake");
      const taskId = NodeId.make("task:stopped-wake");
      const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === parent.runId,
      )!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:stopped-wake:cohort"),
            type: "run.updated",
            threadId,
            runId: parent.runId,
            occurredAt: now,
            payload: {
              ...parentRun,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds: [taskId] },
              },
            },
          },
          {
            id: EventId.make("event:stopped-wake:task"),
            type: "subagent.updated",
            threadId,
            runId: parent.runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId,
              runId: parent.runId,
              parentNodeId: parent.rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Do background work",
              title: "Background test",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "claimed", observedByRunId: null },
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("stopped-wake"),
        threadId,
        messageId,
        text: "Delegated task completed",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: { parentRunId: parent.runId, generation: 1, taskIds: [taskId] },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      // The provider drops the queued wake unread, which leaves it owed until the run ends.
      const wakeDropped = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "turn-item.updated" && event.payload.status === "pending",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "steer.updated",
        driver,
        threadId,
        runId: userRun.runId,
        messageId,
        status: "cancelled",
      });
      yield* Fiber.join(wakeDropped);
      // The queued run leaves the queue only once the stopped run's reaction has finished.
      yield* queueMessage("message:sentinel");
      const sentinelDequeued = yield* runSettled(
        (run) =>
          run.userMessageId === MessageId.make("message:sentinel") && run.status !== "queued",
      );
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: userRun.runId,
      });
      yield* worker.drain();
      yield* Fiber.join(sentinelDequeued);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        final.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      assert.deepEqual(final.runs.find((run) => run.id === parent.runId)?.delegatedCompletion, {
        disposition: "open",
        nextGeneration: 2,
        delivery: null,
      });
      assert.deepEqual(
        final.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
        ["cancelled"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #26695 cancelling a Copilot prompt to steer it kills its background agents
it.effect("queues a steer until the turn ends when the provider cannot steer it", () =>
  Effect.gen(function* () {
    const { events, started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-unsupported", false, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:steer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, []);
      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 1);
      assert.equal(held.runs.find((run) => run.id === first.runId)?.status, "running");
      const queued = held.runs.find((run) => run.userMessageId === messageId);
      assert.equal(queued?.status, "queued");

      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = held.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 2);
      assert.equal(started[1]?.runId, queued?.id);
      assert.equal(started[1]?.message.text, "follow up");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a runtime mode change that would end the running turn", () =>
  Effect.gen(function* () {
    const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "runtime-mode-active-turn",
      false,
      true,
      Effect.void,
      true,
      undefined,
      () => Effect.void,
      [],
      false,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower-active"),
          threadId,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorDispatchError");
      assert.include(String(refused.cause), "Stop the current turn to change the runtime mode.");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.thread.runtimeMode, "full-access");
      assert.equal(after.runs[0]?.status, "running");
      assert.notEqual(after.providerSessions[0]?.status, "stopped");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("same-mode-active"),
        threadId,
        runtimeMode: "full-access",
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const kept = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(kept.runs[0]?.status, "running");
      assert.deepEqual(kept.providerSessions, after.providerSessions);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["never-opened", "idle-released"] as const)(
  "keeps a starting turn's runtime mode while its session is %s",
  (sessionState) =>
    Effect.gen(function* () {
      const name = `runtime-mode-starting-${sessionState}`;
      const { cwd, events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        name,
        false,
        true,
        Effect.void,
        true,
        undefined,
        () => Effect.void,
        [],
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (threadId: ThreadId, text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(text),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        const threadId = ThreadId.make(`thread:${name}`);
        if (sessionState === "idle-released") {
          yield* startFirstTurn;
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const turn = projection.providerTurns[0]!;
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver: projection.providerSessions[0]!.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(settled);
          yield* worker.drain();
          yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).release({
            providerSessionId: projection.providerSessions[0]!.id,
            reason: "idle_timeout",
          });
        } else {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: "Lower the mode",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
        }
        const before = started.length;
        yield* send(threadId, "starting");
        const starting = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        assert.equal(starting.status, "starting");
        const lower = (commandId: string) =>
          orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(commandId),
            threadId,
            runtimeMode: "approval-required",
          });
        const refused = yield* lower("lower-starting").pipe(Effect.flip);
        assert.ok(refused._tag === "OrchestratorDispatchError");
        assert.include(String(refused.cause), "Stop the current turn to change the runtime mode.");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.runtimeMode,
          "full-access",
        );

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: starting.id,
        });
        yield* lower("lower-stopped");
        yield* worker.drain();
        assert.lengthOf(started, before);
        yield* send(threadId, "supervised");
        yield* worker.drain();
        assert.lengthOf(started, before + 1);
        assert.include(started.at(-1)?.message.text, "supervised");
        assert.equal(started.at(-1)?.runtimePolicy.runtimeMode, "approval-required");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "refuses a limited caller's steer into a turn started before its thread was lowered",
  () =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steer-above-limit");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Codex keeps its session, and its running turn the full-access policy it started with.
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower"),
          threadId,
          runtimeMode: "approval-required",
        });
        const steer = {
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "follow up",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          createdBy: "agent",
          creationSource: "mcp",
        } as const;
        const refused = yield* orchestrator
          .dispatch(steer)
          .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
        assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
        assert.equal(refused.runtimeMode, "full-access");
        yield* worker.drain();
        assert.deepEqual(steered, []);

        // The refusal records nothing, and a caller without the limit still reaches the turn.
        yield* orchestrator.dispatch(steer);
        yield* worker.drain();
        assert.lengthOf(steered, 1);

        // The turn's own record decides: one that started within the limit takes the steer.
        const attempt = (yield* orchestrator.getThreadProjection(threadId)).attempts[0]!;
        assert.deepEqual(attempt.startedModes, {
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("started-supervised"),
              type: "run-attempt.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...attempt, startedModes: supervised },
            },
          ],
        });
        yield* orchestrator
          .dispatch({
            ...steer,
            commandId: CommandId.make("steer-within"),
            messageId: MessageId.make("message:steer-within"),
          })
          .pipe(Effect.provideService(DispatchModeLimit, supervised));
        yield* worker.drain();
        assert.lengthOf(steered, 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("queues a limited caller's steer into a turn that is not running yet", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-not-ready");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("turn-not-ready"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      const steer = (name: string) =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "follow up",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "agent",
          creationSource: "mcp",
        }) as const;
      const queuedBy = Effect.fn("queuedBy")(function* (name: string) {
        return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`message:${name}`),
        )!;
      });
      // Every MCP caller carries a limit; one at full access parks its steer like the owner.
      yield* orchestrator.dispatch(steer("parked")).pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const parked = yield* queuedBy("parked");
      assert.equal(parked.steerWhenReadyRunId, started[0]!.runId);

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      // A parked steer is delivered by the server itself, which carries no caller limit.
      yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-parked"),
          threadId,
          runId: parked.id,
          text: "rewritten",
        })
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.isUndefined((yield* queuedBy("parked")).steerWhenReadyRunId);

      yield* orchestrator
        .dispatch(steer("steer"))
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      const queued = yield* queuedBy("steer");
      assert.isUndefined(queued.steerWhenReadyRunId);

      yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        })
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      const kept = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === queued.id,
      )!;
      assert.equal(kept.status, "queued");
      assert.isUndefined(kept.steerWhenReadyRunId);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses a limited caller's answer to a turn started above its limit", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("answer-above");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("request:question");
      const session = (yield* orchestrator.getThreadProjection(threadId)).providerSessions[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("question"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: started[0]!.rootNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: session.id },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      const respond = {
        type: "runtime-request.respond",
        commandId: CommandId.make("respond"),
        threadId,
        requestId,
        decision: "accept",
      } as const;
      const refused = yield* orchestrator
        .dispatch(respond)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.runtimeMode, "full-access");

      yield* orchestrator.dispatch(respond);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
        "resolved",
      );
    }).pipe(Effect.provide(layer));
  }),
);

// A manager relayed a user's answer with t3_thread_send while the worker's turn waited on
// AskUserQuestion; the send reported steered and the worker stayed blocked.
it.effect("refuses an agent's steer into a turn blocked on a live question", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-question");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("request:question");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("question"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: turn.nodeId,
              providerTurnId: turn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: projection.providerSessions[0]!.id,
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      const send = (name: string, source: "mcp" | "web") =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "Use Postgres.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: projection.runs[0]!.id },
          deliveryIntent: "auto",
          createdBy: source === "mcp" ? "agent" : "user",
          creationSource: source,
        }) as const;
      const refused = yield* orchestrator.dispatch(send("relay", "mcp")).pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorSteerBlockedByQuestionError");
      assert.deepEqual(refused.requestIds, [requestId]);
      assert.include(refused.message, requestId);
      yield* worker.drain();
      assert.deepEqual(steered, []);
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(threadId)).messages.some(
          (message) => message.id === MessageId.make("message:relay"),
        ),
      );

      // The user's own steer is unchanged.
      yield* orchestrator.dispatch(send("user", "web"));
      yield* worker.drain();
      assert.lengthOf(steered, 1);

      // The refusal records no receipt, so the same send goes through once the question is answered.
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId,
        answers: { database: "Postgres" },
      });
      yield* orchestrator.dispatch(send("relay", "mcp"));
      yield* worker.drain();
      assert.lengthOf(steered, 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a scheduled steer queued behind a request that lands after the check", () =>
  Effect.gen(function* () {
    const { steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("scheduled-steer-request");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("request:approval");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const targetRunId = projection.runs[0]!.id;
      const turn = projection.providerTurns[0]!;
      const setRequest = (status: "pending" | "resolved") =>
        Effect.flatMap(EventSink.EventSinkV2, (sink) =>
          sink.write({
            events: [
              {
                id: EventId.make(`approval:${status}`),
                type: "runtime-request.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: turn.nodeId,
                  providerTurnId: turn.id,
                  nativeRequestRef: null,
                  kind: "command",
                  status,
                  responseCapability: {
                    type: "live",
                    providerSessionId: projection.providerSessions[0]!.id,
                  },
                  createdAt: now,
                  resolvedAt: status === "pending" ? null : now,
                },
              },
            ],
          }),
        );
      const send = (name: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          scheduledTaskId: ScheduledTaskId.make("task:watchdog"),
          text,
          attachments: [],
          // What the scheduler chose while the turn still looked free.
          dispatchMode: { type: "steer_active", targetRunId },
          deliveryIntent: "auto",
          createdBy: "user",
          creationSource: "web",
        });
      const queuedRuns = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.filter((run) => run.status === "queued"),
      );

      yield* setRequest("pending");
      yield* send("scheduled", "check on the subagents");
      const [queued, ...others] = yield* queuedRuns;
      assert.ok(queued);
      assert.lengthOf(others, 0);
      const promote = {
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("scheduled-promotion"),
        threadId,
        queuedRunId: queued.id,
        targetRunId,
        unattended: true,
      } as const;
      const refused = yield* orchestrator.dispatch(promote).pipe(Effect.flip);
      assert.include(String((refused as { cause?: unknown }).cause), "stays queued");
      const steerQueued = (name: string, queuedRunId: RunId) =>
        threads.steerQueuedRun({ threadId, commandId: CommandId.make(name), queuedRunId });
      assert.isFalse(yield* steerQueued("early-exit", queued.id));
      assert.deepEqual(yield* queuedRuns, [queued]);

      // Once the request is answered, the waiting copy joins the turn without stopping it.
      yield* setRequest("resolved");
      const sql = yield* SqlClient.SqlClient;
      // A finished turn that cannot be decoded does not stop the steer, because it is never read.
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, provider_thread_id, thread_id, node_id, ordinal, status, payload_json)
        VALUES ('provider-turn:old', 'provider-thread:old', ${threadId}, 'node:old', 0, 'completed', '{}')`;
      assert.isTrue(yield* steerQueued("after-request", queued.id));
      yield* sql`DELETE FROM orchestration_v2_projection_provider_turns
        WHERE provider_turn_id = 'provider-turn:old'`;
      yield* worker.drain();
      const prompts = () => steered.map((text) => text.split("\n").at(-1));
      assert.deepEqual(prompts(), ["check on the subagents"]);
      assert.lengthOf(yield* queuedRuns, 0);

      // A free turn takes the next occurrence at once.
      yield* send("free", "check again");
      yield* worker.drain();
      assert.deepEqual(prompts(), ["check on the subagents", "check again"]);
      assert.deepEqual(interrupted, []);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    );
  }),
);

it.effect("a linked agent's queued message only holds back its own later sends", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("linked-order");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const targetRunId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      const sender = {
        environmentId: EnvironmentId.make("one"),
        threadId: ThreadId.make("thread:sender"),
        title: "Sender",
      };
      const send = (text: string, linkedSender?: OrchestrationV2LinkedSender) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(text),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            ...(linkedSender === undefined ? {} : { linkedSender }),
          })
          .pipe(Effect.andThen(worker.drain()));
      yield* send("/context", sender);
      yield* send("same sender", { ...sender, title: "Renamed" });
      assert.deepEqual(steered, []);

      yield* send("other thread", { ...sender, threadId: ThreadId.make("thread:other") });
      yield* send("other environment", { ...sender, environmentId: EnvironmentId.make("two") });
      yield* send("local");
      assert.lengthOf(steered, 3);
      assert.match(steered[0]!, /other thread$/);
      assert.match(steered[1]!, /other environment$/);
      assert.match(steered[2]!, /local$/);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["running", "queued", "queued"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queued automatic notices do not hold back an agent's automatic sends", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("notice-barrier");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const targetRunId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      const send = (
        text: string,
        extra: Partial<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>>,
      ) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(text),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId },
            createdBy: "agent",
            creationSource: "mcp",
            ...extra,
          })
          .pipe(Effect.andThen(worker.drain()));
      const notice = {
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        notification: { source: { kind: "system" }, outcome: "completed", summary: "Finished" },
      } as const;
      yield* send("launch completed", notice);
      yield* send("handoff succeeded", { ...notice, senderThreadId: threadId });

      yield* send("scheduled check", {
        deliveryIntent: "auto",
        scheduledTaskId: ScheduledTaskId.make("task:check"),
      });
      yield* send("same thread check", { deliveryIntent: "auto", senderThreadId: threadId });
      assert.lengthOf(steered, 2);
      assert.match(steered[0]!, /scheduled check$/);
      assert.match(steered[1]!, /same thread check$/);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["running", "queued", "queued"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("agent auto sends stop overtaking a turn queued for too long", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("queued-fairness");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const targetRunId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      const send = (text: string, sender: string, mode: "auto" | "steer" | "queue") =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(text),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            ...(mode === "queue"
              ? { dispatchMode: { type: "queue_after_active" }, explicitQueue: true }
              : { dispatchMode: { type: "steer_active", targetRunId }, deliveryIntent: mode }),
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make(sender),
          })
          .pipe(Effect.andThen(worker.drain()));
      yield* send("next task", "thread:lead", "queue");
      yield* send("lead fix", "thread:lead", "auto");
      yield* send("worker ping", "thread:worker", "auto");
      assert.lengthOf(steered, 2);

      yield* TestClock.adjust("5 minutes");
      yield* send("late ping", "thread:worker", "auto");
      yield* send("explicit steer", "thread:worker", "steer");
      assert.lengthOf(steered, 3);
      assert.match(steered[2]!, /explicit steer$/);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["running", "queued", "queued"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #39404 a later agent message steers ahead of one queued behind /compact
it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-order-after-compact",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const nextRunning = Effect.fn("nextRunning")(function* () {
        return yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      });
      const lock = (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        threadId,
        Effect.void,
      );
      const finishTurn = Effect.fn("finishTurn")(function* (index: number) {
        const turnInput = started[index]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
          (candidate) => candidate.runAttemptId === turnInput.attemptId,
        )!;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turnInput.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: turnInput.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
      });
      yield* finishTurn(0);
      const compactRunning = yield* nextRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("compact"),
        threadId,
        messageId: MessageId.make("message:compact"),
        text: "/compact",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(compactRunning);
      yield* lock;
      const sendFromAgent = (codeword: string) =>
        Effect.gen(function* () {
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${codeword}`),
            threadId,
            messageId: MessageId.make(`message:${codeword}`),
            text: codeword,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: active.id },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:orchestrator"),
          });
          yield* worker.drain();
        });
      yield* sendFromAgent("ALPHA");
      yield* sendFromAgent("BRAVO");
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 2);
      assert.deepEqual(steered, []);

      const alphaRunning = yield* nextRunning();
      yield* finishTurn(1);
      yield* Fiber.join(alphaRunning);
      yield* lock;
      assert.deepEqual(
        started.map((turn) => turn.message.text.split("\n").at(-1)),
        ["first", "/compact", "ALPHA"],
      );

      yield* sendFromAgent("CHARLIE");
      const delivered = [...steered, ...started.slice(3).map((turn) => turn.message.text)]
        .map((text) => text.split("\n").at(-1))
        .filter((text) => text === "BRAVO" || text === "CHARLIE");
      // Whatever reaches the agent so far does so in send order: CHARLIE never before BRAVO.
      assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #41455 one sender's queued message holds back another sender's automatic steer
it.effect("an agent's automatic send steers past another sender's queued message", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-steer-past-other-sender",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      )!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-first"),
        threadId,
        messageId: MessageId.make("message:queued-first"),
        text: "queued first",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:sender-a"),
      });
      yield* worker.drain();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-urgent"),
        threadId,
        messageId: MessageId.make("message:urgent"),
        text: "urgent",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: active.id },
        deliveryIntent: "auto",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:sender-c"),
      });
      yield* worker.drain();

      assert.lengthOf(started, 1);
      assert.deepEqual(
        steered.map((text) => text.split("\n").at(-1)),
        ["urgent"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #33454 a steer that restarts a completion wake run left its cohort claimed forever
const restartCompletionWake = Effect.fn("restartCompletionWake")(function* (
  harness: Pick<
    Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
    "events" | "started" | "startFirstTurn"
  >,
  siblingFinishesFirst: boolean,
  userRunBeforeWake = false,
  intentNamesTarget = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* harness.startFirstTurn;
  const watchRun = (runId: string, status: string) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const watchTurnRunning = (ordinal: number) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.ordinal === ordinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.gen(function* () {
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.runAttemptId === turn.attemptId,
      )!;
      const settled = yield* watchRun(turn.runId, "completed");
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...providerTurn,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
    });

  const origin = harness.started[0]!;
  const firstTaskId = NodeId.make("task:steered-wake-first");
  const siblingTaskId = NodeId.make("task:steered-wake-sibling");
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [firstTaskId, siblingTaskId].map((taskId) => ({
      id: EventId.make(`event:seed:${taskId}`),
      type: "subagent.updated" as const,
      threadId,
      runId: origin.runId,
      nodeId: taskId,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:box"),
          threadId: ThreadId.make(`thread:remote:${taskId}`),
          label: "box",
        },
        nativeTaskRef: null,
        prompt: "Do background work",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    })),
  });
  yield* finishTurn(origin);
  // The wake queues behind a user run that started after the origin run finished.
  if (userRunBeforeWake) {
    const userRunning = yield* watchTurnRunning(2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:user-run"),
      threadId,
      messageId: MessageId.make("message:user-run"),
      text: "unrelated question",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(userRunning);
  }

  const completeTask = (taskId: NodeId) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-complete:${taskId}`),
      parentThreadId: threadId,
      taskId,
      status: "completed",
      result: `${taskId} finished`,
      stoppedThere: "ran-out",
    });
  yield* completeTask(firstTaskId);
  const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === origin.runId,
  )!.delegatedCompletion!.delivery!;
  assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:first-wake"),
    threadId,
    messageId: firstDelivery.messageId,
    text: "Delegated task completed",
    attachments: [],
    modelSelection: runSelection,
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: {
      parentRunId: origin.runId,
      generation: firstDelivery.generation,
      taskIds: firstDelivery.taskIds,
    },
    createdBy: "agent",
    creationSource: "server",
  });
  const wakeOrdinal = userRunBeforeWake ? 3 : 2;
  const wakeRunning = yield* watchTurnRunning(wakeOrdinal);
  if (userRunBeforeWake) yield* finishTurn(harness.started[1]!);
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* Fiber.join(wakeRunning);
  const wake = harness.started[wakeOrdinal - 1]!;
  assert.equal(wake.message.messageId, firstDelivery.messageId);
  if (userRunBeforeWake) {
    // The wake's run holds a compaction, so the origin run's records are older than the window.
    const compactedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:wake-compaction"),
          type: "turn-item.updated" as const,
          threadId,
          runId: wake.runId,
          nodeId: wake.rootNodeId,
          occurredAt: compactedAt,
          payload: {
            id: TurnItemId.make("item:wake-compaction"),
            threadId,
            runId: wake.runId,
            nodeId: wake.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "completed" as const,
            title: null,
            startedAt: compactedAt,
            completedAt: compactedAt,
            updatedAt: compactedAt,
            type: "compaction" as const,
            driver,
          },
        },
      ],
    });
  }

  if (siblingFinishesFirst) {
    yield* completeTask(siblingTaskId);
  }

  // The provider cannot steer natively, so the steer restarts the wake run.
  const steeredRunning = yield* watchTurnRunning(wakeOrdinal + 1);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:steer-wake"),
    threadId,
    messageId: MessageId.make("message:steer-wake"),
    text: "also check the logs",
    attachments: [],
    modelSelection: runSelection,
    ...(intentNamesTarget
      ? { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: "restart" as const }
      : { dispatchMode: { type: "steer_active" as const, targetRunId: wake.runId } }),
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(steeredRunning);
  const steered = harness.started[wakeOrdinal]!;
  assert.equal(steered.runId, wake.runId);
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (attempt) => attempt.id === steered.attemptId,
    )?.reason,
    "steering_restart",
  );
  return {
    threadId,
    origin,
    wake,
    steered,
    firstTaskId,
    siblingTaskId,
    watchRun,
    finishTurn,
    completeTask,
  };
});

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const {
        threadId,
        origin,
        wake,
        steered,
        firstTaskId,
        siblingTaskId,
        watchRun,
        finishTurn,
        completeTask,
      } = yield* restartCompletionWake(harness, false);

      // A follow-up queued behind the wake starts once the terminal-run listener has settled it.
      const followUp = MessageId.make("message:follow-up");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:follow-up"),
        threadId,
        messageId: followUp,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const followUpRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === followUp,
      )!;
      const followUpStarted = yield* watchRun(followUpRun.id, "starting");
      yield* finishTurn(steered);
      yield* Fiber.join(followUpStarted);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === wake.runId,
        )?.status,
        "completed",
      );

      yield* completeTask(siblingTaskId);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const tasks = new Map(
        final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
      );
      assert.deepInclude(
        final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [siblingTaskId] },
        "the sibling finished after the steered wake but no new completion wake was reserved",
      );
      assert.equal(tasks.get(siblingTaskId), "claimed");
      assert.equal(
        tasks.get(firstTaskId),
        "delivered",
        "the steered wake run's own task stays claimed after that run completed",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "settles a steered completion wake whose parent run is before the last compaction (restart by intent: %s)",
  (intentNamesTarget) =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        `steered-wake-after-compaction-${intentNamesTarget}`,
        true,
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, steered, firstTaskId, finishTurn } = yield* restartCompletionWake(
          harness,
          false,
          true,
          intentNamesTarget,
        );
        yield* finishTurn(steered);
        const tasks = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(
          tasks.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "delivered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "offers the next completion wake when a steer restarts a wake a sibling finished behind",
  () =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        "steered-completion-wake-behind",
        true,
        false,
      );
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const requests = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) => Effect.sync(() => void offers.push(request)),
        take: Effect.never,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, origin, firstTaskId, siblingTaskId } = yield* restartCompletionWake(
          harness,
          true,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const delivery = projection.runs.find((run) => run.id === origin.runId)?.delegatedCompletion
          ?.delivery;
        assert.deepInclude(delivery ?? {}, { generation: 2, taskIds: [siblingTaskId] });
        const tasks = new Map(
          projection.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.equal(tasks.get(firstTaskId), "delivered");
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.deepEqual(offers.at(-1)?.delegatedCompletion, {
          parentRunId: origin.runId,
          generation: 2,
          messageId: delivery!.messageId,
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(requests))));
    }),
);

// Codex flushes held drafts after the final answer; reserve their pre-steer position before turn end.
it.effect("keeps a held commentary draft before the steer when turn end flushes it", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-held-draft");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const assistantItem = (id: string, text: string, streaming: boolean) =>
        ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: TurnItemId.make(id),
            threadId,
            runId: first.runId,
            nodeId: first.rootNodeId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: streaming ? "running" : "completed",
            title: null,
            startedAt: now,
            completedAt: streaming ? null : now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:${id}`),
            text,
            streaming,
          },
        }) satisfies ProviderAdapter.ProviderAdapterV2Event;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );

      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", true));
      const commentaryWritten = yield* watch(
        (event) => event.type === "turn-item.updated" && event.payload.id === "commentary",
      );
      yield* Queue.offer(events, assistantItem("commentary", "Checking the popover.", false));
      yield* Fiber.join(commentaryWritten);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "fix the popover",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const settled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      yield* Queue.offer(events, assistantItem("answer", "All fixed.", false));
      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", false));
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();

      const items = (yield* orchestrator.getThreadProjection(threadId)).turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message"
            ? [String(item.messageId)]
            : item.type === "assistant_message"
              ? [String(item.id)]
              : [],
        );
      assert.deepEqual(items, ["message:first", "draft", "commentary", "message:steer", "answer"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["auto", "deferred", "promote-edited"] as const)(
  "rejects expanded steering input before commit: %s",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, interrupted, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness(`oversized-steer-${delivery}`, true);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sink = yield* EventSink.EventSinkV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const citation = serializeAssistantCitation({
            version: 1,
            environmentId: EnvironmentId.make("env"),
            threadId,
            messageId: MessageId.make("assistant"),
            text: "\u0001".repeat(8_000),
            start: 0,
            end: 8_000,
            prefix: "",
            suffix: "",
          });
          const text = `${"x".repeat(80_000)}${citation}`;
          // Context excerpts are not part of the limit, matching the web composer's check.
          const largeContextText =
            "Read [one](t3-context://v1/terminal/one) and [two](t3-context://v1/terminal/two)";
          const context = {
            version: 1 as const,
            records: (["one", "two"] as const).map((id) => ({
              version: 1 as const,
              kind: "terminal" as const,
              contextId: ComposerContextId.make(id),
              label: id,
              terminalId: "terminal",
              terminalLabel: "Terminal",
              lineStart: 1,
              lineEnd: 1,
              text: "y".repeat(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
            })),
          };
          assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          assert.isAbove(
            expandAssistantCitationsForProvider(text).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          assert.isAbove(
            projectComposerContextForProvider({
              text: largeContextText,
              records: context.records,
            }).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          if (delivery === "deferred") {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("turn-not-ready"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...turn, status: "pending" },
                },
              ],
            });
          }
          const commandId = CommandId.make("oversized-steer");
          let command: Parameters<typeof orchestrator.dispatch>[0] = {
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make("oversized"),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: delivery === "deferred" ? "steer" : "auto",
            createdBy: "user",
            creationSource: "mobile",
          };
          if (delivery === "promote-edited") {
            yield* orchestrator.dispatch({
              ...command,
              commandId: CommandId.make("queue"),
              text: "Initially valid queued message",
              dispatchMode: { type: "queue_after_active" },
              deliveryIntent: undefined,
            });
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "queued",
            )!;
            yield* orchestrator.dispatch({
              type: "queued-run.edit",
              commandId: CommandId.make("edit"),
              threadId,
              runId: queued.id,
              text,
            });
            command = {
              type: "queued-message.promote-to-steer",
              commandId,
              threadId,
              queuedRunId: queued.id,
              targetRunId: first.runId,
            };
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          assert.equal(
            userFacingDispatchErrorMessage(error),
            `Message exceeds 120,000 characters after expanding quotes (it has ${expandAssistantCitationsForProvider(text).length.toLocaleString("en-US")}). Shorten it and try again.`,
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          assert.deepEqual(yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect), []);
          yield* worker.drain();
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.deepEqual(steered, []);
          assert.deepEqual(interrupted, []);
          assert.lengthOf(started, 1);
          if (delivery === "auto") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("large-context-steer"),
              threadId,
              messageId: MessageId.make("large-context"),
              text: largeContextText,
              context,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              createdBy: "user",
              creationSource: "mobile",
            });
            yield* worker.drain();
            assert.lengthOf(steered, 1);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(["queue_after_active", "start_immediately"] as const)(
  "rejects an over-limit message from a workflow before commit: %s",
  (dispatchMode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          `oversized-system-${dispatchMode}`,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const before = yield* orchestrator.getThreadProjection(threadId);
          const error = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("oversized-system"),
              threadId,
              messageId: MessageId.make("oversized-system"),
              text: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 30_000),
              attachments: [],
              dispatchMode: { type: dispatchMode },
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          yield* worker.drain();
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.lengthOf(started, 1);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("steers a promoted queued message with the selection it was queued with", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-queued-selection",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: composerSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, ["queued"]);
      assert.deepEqual(projection.thread.modelSelection, composerSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { label: "steered into the last turn starts from its checkpoint", steered: true, edited: false },
  { label: "steered before a hand edit snapshots the workspace", steered: true, edited: true },
  { label: "removed from the queue snapshots the workspace", steered: false, edited: false },
])("a turn after a queued message $label", ({ steered, edited }) =>
  Effect.gen(function* () {
    const { cwd, events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `baseline-after-queued-${steered}-${edited}`,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (
        name: string,
        dispatchMode: { readonly type: "queue_after_active" | "start_immediately" },
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: name,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode,
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", { type: "queue_after_active" });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch(
        steered
          ? {
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("promote"),
              threadId,
              queuedRunId: queuedRun.id,
              targetRunId: started[0]!.runId,
            }
          : {
              type: "queued-run.cancel",
              commandId: CommandId.make("remove"),
              threadId,
              runId: queuedRun.id,
            },
      );
      yield* worker.drain();
      const completed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === started[0]!.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: started[0]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      if (edited) {
        yield* FileSystem.FileSystem.use((fileSystem) =>
          fileSystem.writeFileString(`${cwd}/by-hand.txt`, "by hand\n"),
        ).pipe(Effect.provide(NodeServices.layer));
      }
      yield* send("next", { type: "start_immediately" });
      yield* worker.drain();

      const end = (yield* orchestrator.getThreadProjection(threadId)).checkpoints.find(
        (checkpoint) => checkpoint.runId === started[0]!.runId,
      )!;
      const git = (args: ReadonlyArray<string>) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
          spawner.string(ChildProcess.make("git", args, { cwd })),
        ).pipe(Effect.provide(NodeServices.layer));
      // --verify prints a commit only when the ref resolves to one.
      const commitOf = (ref: string) => git(["rev-parse", "--verify", `${ref}^{commit}`]);
      const baselineRef = `${end.ref.slice(0, end.ref.lastIndexOf("/"))}/${queuedRun.ordinal}`;
      const [baseline, source] = [yield* commitOf(baselineRef), yield* commitOf(end.ref)];
      assert.match(baseline, /^[0-9a-f]{40,64}\n$/);
      assert.match(source, /^[0-9a-f]{40,64}\n$/);
      assert.strictEqual(baseline === source, steered && !edited);
      // The edit is part of where the next turn starts, so it is not one of its changes.
      const handEdit = yield* git(["ls-tree", "--name-only", baselineRef, "by-hand.txt"]);
      assert.strictEqual(handEdit.trim(), edited ? "by-hand.txt" : "");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("steers a promoted scheduled delivery with the thread's current selection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-scheduled-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled"),
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          text: "scheduled",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.deepEqual(queuedRun.modelSelection, runSelection);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, [
          '[App message: scheduled task "task:scheduled" sent this prompt, not the user typing in this chat.]\n\nscheduled',
        ]);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("steers a deferred agent message on a pick made while it waited", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn, events } =
        yield* nextTurnSelectionHarness("deferred-agent-steer-selection");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("turn-not-ready"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...turn, status: "pending" },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent-steer"),
          threadId,
          messageId: MessageId.make("message:agent-steer"),
          text: "agent steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const deferred = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.equal(deferred.steerWhenReadyRunId, started[0]!.runId);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        const promoted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === deferred.id &&
              event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
        yield* Fiber.join(promoted);
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.deepEqual(steeredSelections, [composerSelection]);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
          composerSelection,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const claudeAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: claudeSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("the Claude instance never starts a turn here"),
};

// Queues a scheduled delivery behind the Codex turn, stops that turn (Stop holds the queue), then
// switches the thread to Claude: a thread changes instance only while no run is active.
const scheduledDeliveryAfterClaudeSwitch = (name: string, text: string) =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness(
      name,
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [claudeAdapter],
    );
    const queueAndSwitch = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled"),
        threadId,
        messageId: MessageId.make("message:scheduled"),
        scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.equal(queuedRun.providerInstanceId, instanceId);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const first = harness.started[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });
      yield* worker.drain();
      const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(stopped.find((run) => run.id === first.runId)?.status, "interrupted");
      const held = stopped.find((run) => run.id === queuedRun.id);
      assert.equal(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select-claude"),
        threadId,
        modelSelection: claudeSelection,
      });
      return { threadId, queuedRun };
    });
    return { ...harness, queueAndSwitch };
  });

it.effect("checks an edited scheduled /goal against the thread's current provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "edit-scheduled-goal",
        "scheduled",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        const editError = yield* orchestrator
          .dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId,
            runId: queuedRun.id,
            text: "/goal pause",
          })
          .pipe(Effect.flip);

        assert.match(String(editError.cause), /Claude goals cannot be paused or resumed/);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (message) => message.id === queuedRun.userMessageId,
          )?.text,
          "scheduled",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("checks a queued scheduled /goal against the thread's current provider at start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "start-scheduled-goal",
        "/goal pause",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failure = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === queuedRun.id,
        );
        assert.equal(started.length, 1);
        assert.equal(projection.runs.find((run) => run.id === queuedRun.id)?.status, "failed");
        assert.equal(
          failure?.type === "error" ? failure.failure.code : null,
          "queued_start_failed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("marks the model switch on a promoted message that restarts the turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-restart-switch",
      true,
      false,
    );
    const otherSelection = { ...runSelection, model: "other-model" };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: otherSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const promoted = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "message:queued",
      );
      assert.deepEqual(promoted?.type === "user_message" ? promoted.modelSwitch : undefined, {
        from: runSelection,
        to: otherSelection,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-after-stop");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      // The worker has not delivered the interrupt yet, so the run still reads as running.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: first.runId,
        })
        .pipe(Effect.flip);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");
      assert.deepEqual(steered, []);
      const queued = projection.runs.find((run) => run.id === queuedRun.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.queueHeld);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #32891 a restart that Stop already reached is lost
it.effect.each([false, true])(
  "refuses a steer after Stop (provider turn ready: %s)",
  (providerTurnReady) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("restart-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("turn-not-ready"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...turn, status: "pending" },
              },
            ],
          });
        }
        const steerError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "steer",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.equal(steerError._tag, "OrchestratorDispatchError");
        assert.include(String(steerError.cause), "is stopping and cannot be steered");
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("restore-ready-turn"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: turn,
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a user's composer steer waits its turn when Stop already reached the run", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "composer-steer-after-stop",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
      });
      const steer = (text: string, createdBy: "user" | "agent") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          deliveryIntent: "steer",
          createdBy,
          creationSource: createdBy === "user" ? "web" : "mcp",
        });
      const refused = yield* steer("agent too late", "agent").pipe(Effect.flip);
      assert.include(String(refused.cause), "is stopping and cannot be steered");
      yield* steer("follow up", "user");
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["running", "queued"],
      );
      const followUpStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((event) => event.type === "run.updated" && event.payload.ordinal === 2),
        Stream.filter(
          (event) => event.type === "run.updated" && event.payload.status === "starting",
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* worker.drain();
      yield* Fiber.join(followUpStarted);
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["first", "follow up"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #32891 a restart that arrives after the turn ended is lost
it.effect.each([
  { status: "completed", settled: true },
  { status: "completed", settled: false },
  { status: "interrupted", settled: true },
  { status: "interrupted", settled: false },
  { status: "cancelled", settled: false },
] as const)(
  "starts a restart that missed the turn ($status, run settled: $settled) as a new turn",
  ({ status, settled: runSettled }) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `restart-after-${status}-${runSettled ? "settled" : "unsettled"}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const turnEnded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.id === turn.id &&
              event.payload.status === status,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(turnEnded);
        const settleRun = Effect.gen(function* () {
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status !== "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(settled);
          yield* worker.drain();
        });
        if (runSettled) yield* settleRun;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        if (!runSettled) {
          const restartLeftQueue = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === "message:restart" &&
                event.payload.status !== "queued",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settleRun;
          yield* Fiber.join(restartLeftQueue);
          yield* worker.drain();
        }

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart into a failed provider turn is lost
it.effect("queues a restart sent into a provider turn that failed before its run settled", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "restart-after-failed-unsettled",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const turnFailed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.id === turn.id &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
      });
      yield* Fiber.join(turnFailed);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "restart",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === "message:restart")?.status,
        "queued",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues a plain send behind the stopped queue and releases its hold", () =>
  Effect.gen(function* () {
    const interruptReached = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "plain-send-after-stop",
      false,
      true,
      Deferred.succeed(interruptReached, undefined).pipe(
        Effect.andThen(Deferred.await(releaseInterrupt)),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (id: string, delivery: "queue" | "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          ...(delivery === "queue"
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", "queue");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
        holdQueue: true,
      });
      // The provider has not stopped yet, so a plain send still resolves to a steer.
      yield* send("sent", "auto");
      // Once the stop settles, the run-update reactor promotes the queue on
      // its own fiber, so read the queue while the provider is still stopping.
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(interruptReached);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(started.length, 1);
      const queued = projection.runs
        .filter((run) => run.status === "queued")
        .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
      assert.deepEqual(
        queued.map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["queued", "sent"],
      );
      // The user sent it, so the queue they stopped runs again once the provider stops.
      assert.isFalse(queued.some((run) => run.queueHeld === true));
      yield* Deferred.succeed(releaseInterrupt, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(steered, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "ends the run as interrupted when the provider finishes before an accepted Stop reaches it",
  () =>
    Effect.gen(function* () {
      const interruptReached = yield* Deferred.make<void>();
      const releaseInterrupt = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "stop-loses-to-completion",
        false,
        true,
        Deferred.succeed(interruptReached, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInterrupt)),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
        const draining = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(interruptReached);
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(completed);
        yield* Deferred.succeed(releaseInterrupt, undefined);
        yield* Fiber.join(draining);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === first.runId);
        assert.equal(run?.status, "interrupted");
        assert.isNotNull(run?.checkpointId);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "run_interrupt_result" ? [item.message] : [],
          ),
          ["Stopped by user"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

const goalHarness = Effect.fn("goalHarness")(function* (
  name: string,
  nativeGoals?: boolean,
  needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"],
) {
  const harness = yield* nextTurnSelectionHarness(
    name,
    false,
    true,
    Effect.void,
    true,
    nativeGoals,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    needsOwnTurn,
  );
  const send = (id: string, text: string, delivery: "queue" | "auto", freshContext = false) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: ThreadId.make(`thread:${name}`),
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        modelSelection: runSelection,
        ...(freshContext ? { freshContext } : {}),
        ...(delivery === "queue"
          ? { dispatchMode: { type: "queue_after_active" } }
          : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
        createdBy: "user",
        creationSource: "web",
      });
    });
  const read = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const textOf = (run: (typeof projection.runs)[number]) =>
        projection.messages.find((message) => message.id === run.userMessageId)?.text;
      return {
        queue: projection.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
          .map(textOf),
        started: harness.started.map((turn) => turn.message.text),
        stopRequested: projection.turnItems.some(
          (item) =>
            item.type === "run_interrupt_request" && item.runId === harness.started[0]?.runId,
        ),
      };
    });
  return { ...harness, send, read };
});

it.effect.each([undefined, false, true])(
  "goal dispatch stops the active turn only with native support: %s",
  (nativeGoals) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "goal-steer",
        nativeGoals,
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        yield* send("goal", "/goal all tests pass", "auto");
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: nativeGoals === false ? ["queued", "/goal all tests pass"] : ["queued"],
          started: nativeGoals === false ? ["first"] : ["first", "/goal all tests pass"],
          stopRequested: nativeGoals !== false,
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("starts a goal that names no model on the thread's model ahead of a queued pick", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, read } = yield* goalHarness("goal-ahead-of-pick");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      for (const [id, text, modelSelection] of [
        ["picked", "picked", composerSelection],
        ["goal", "/goal all tests pass", undefined],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode:
            id === "picked" ? { type: "queue_after_active" } : { type: "start_immediately" },
          ...(id === "picked" ? {} : { deliveryIntent: "auto" as const }),
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* worker.drain();

      assert.deepEqual(yield* read(threadId), {
        queue: ["picked"],
        started: ["first", "/goal all tests pass"],
        stopRequested: true,
      });
      assert.deepEqual(started[1]?.modelSelection, runSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts by stopping the running turn when the provider cannot interrupt-restart", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
      "restart-without-interrupt-restart",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "do this instead"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts a restart that stops the running turn ahead of an older held queue", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, send, read } =
      yield* goalHarness("restart-past-held-queue");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      yield* worker.drain();
      const secondRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("second"),
        threadId,
        messageId: MessageId.make("message:second"),
        text: "second",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: started[1]!.runId },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();

      const { queue, started: startedTexts } = yield* read(threadId);
      assert.deepEqual(
        { queue, started: startedTexts },
        {
          queue: ["queued"],
          started: [
            "first",
            ...["second", "do this instead"].map(
              (text) =>
                `[App message: this message came through the app's tools, not from the user typing in this chat.]\n\n${text}`,
            ),
          ],
        },
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reports a restart that stops the running turn as restarted", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* goalHarness("restart-send-delivery");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make("project:restart-send-delivery"),
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        mode: "restart",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const sent = yield* threadManagement.sendToThread(input);
      // Stop holds the replacement before it starts; a replay must still report the restart.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-after-restart"),
        threadId,
      });
      const replayed = yield* threadManagement.sendToThread(input);

      assert.equal(started.length, 1);
      assert.deepEqual([sent.delivery, replayed.delivery], ["restarted", "restarted"]);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
  Effect.gen(function* () {
    const name = "missing-workspace-resume";
    const { cwd, started, layer } = yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`thread:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: "Missing workspace",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: `${cwd}/removed`,
        createdBy: "user",
        creationSource: "web",
      });
      const send = (key: string, text: string, manualContinuationOfRunId?: RunId) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(key),
            threadId,
            messageId: MessageId.make(`message:${key}`),
            text,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
            ...(manualContinuationOfRunId === undefined ? {} : { manualContinuationOfRunId }),
          })
          .pipe(Effect.andThen(worker.drain()));
      yield* send("first", "Original request");
      const failed = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(failed.status, "failed");
      assert.lengthOf(started, 0);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("move"),
        threadId,
        worktreePath: cwd,
      });
      yield* send("continue", "", failed.id);
      assert.lengthOf(started, 1);
      assert.match(started[0]!.message.text, /Original request$/);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["steer", "queue"] as const)("follows a %s send to completion", (mode) =>
  Effect.gen(function* () {
    const name = "steer-retry-after-completion";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "Please report the test result",
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const accepted = yield* threadManagement.sendToThread(input);
      assert.equal(accepted.delivery, mode === "queue" ? "queued" : "steered");
      const active = started[0]!;
      if (mode === "queue") {
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: accepted.run.id,
          targetRunId: active.runId,
        });
      }
      yield* worker.drain();

      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === active.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: active.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(waiting);
      yield* worker.drain();

      if (mode === "queue") {
        assert.lengthOf(started, 1);
        assert.lengthOf(steered, 1);
        const waited = yield* threadManagement.waitForThread({
          projectId: input.projectId,
          threadId,
          runId: accepted.run.id,
          timeoutMs: 1_000,
          untilDelegatedWorkSettled: true,
        });
        assert.equal(waited.run?.id, active.runId);
        assert.equal(waited.resultRun?.id, active.runId);
        return;
      }

      const replayed = yield* threadManagement.sendToThread(input);
      assert.equal(replayed.dispatch.replayed, true);
      assert.equal(replayed.delivery, accepted.delivery);
      assert.equal(replayed.message.id, accepted.message.id);
      assert.equal(replayed.run.id, accepted.run.id);
      assert.equal(replayed.run.status, "completed");

      const restarted = yield* threadManagement
        .sendToThread({
          ...input,
          mode: "restart",
          commandId: CommandId.make("fresh-restart"),
          messageId: MessageId.make("message:fresh-restart"),
        })
        .pipe(Effect.flip);
      assert.equal(restarted._tag, "ThreadManagementNoSteerableRunError");
      const freshSteer = {
        ...input,
        commandId: CommandId.make("fresh-steer"),
        messageId: MessageId.make("message:fresh-steer"),
      };
      const fresh = yield* threadManagement.sendToThread(freshSteer);
      assert.equal(fresh.delivery, "started");
      assert.notEqual(fresh.run.id, accepted.run.id);
      const freshReplay = yield* threadManagement.sendToThread(freshSteer);
      assert.equal(freshReplay.dispatch.replayed, true);
      assert.equal(freshReplay.run.id, fresh.run.id);
      yield* worker.drain();
      assert.deepEqual(steered, [
        `[App message: this message came through the app's tools, not from the user typing in this chat.]\n\n${input.text}`,
      ]);
      assert.lengthOf(started, 2);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("queues a goal clear without stopping work when no goal drives it", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn, send, read } = yield* goalHarness("goal-clear");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued", "/goal clear"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promoting a queued /context moves it first and does not steer", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("slash-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("context", "/context", "queue");
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:context"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["/context", "queued"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("does not report success when Send now cannot move a queued command any further", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
      "slash-promote-already-first",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("ultrathink", "/ultrathink about how to set this up", "queue");
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:ultrathink"),
      )!;
      const promoted = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        })
        .pipe(Effect.flip, Effect.option);
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["/ultrathink about how to set this up"],
        started: ["first"],
        stopRequested: false,
      });
      // Nothing changed, so the click must come back as an error the client can show.
      assert.isTrue(promoted._tag === "Some");
    }).pipe(Effect.provide(layer));
  }),
);

// Send now on a skill message the agent runs only in its own turn
it.effect(
  "promoting a message that needs its own turn moves it first, then says it runs next",
  () =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "own-turn-promote",
        undefined,
        ({ text }) => Effect.succeed(text.includes("$aso")),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        yield* send("skill", "list it using $aso", "queue");
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:skill"),
        )!;
        const promote = (id: string) =>
          orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make(id),
            threadId,
            queuedRunId: queuedRun.id,
            targetRunId: started[0]!.runId,
          });
        yield* promote("promote");
        yield* worker.drain();
        const again = yield* promote("promote-again").pipe(Effect.flip);
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: ["list it using $aso", "queued"],
          started: ["first"],
          stopRequested: false,
        });
        assert.include(String(again.cause), "will run when the turn ends");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("promoting a reply whose quoted response names a skill steers it", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send } = yield* goalHarness(
      "quoted-skill-promote",
      undefined,
      ({ text }) => Effect.succeed(text.includes("$aso")),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send(
        "reply",
        "[$aso was blocked](t3-context://v1/response/response_m1) Why?",
        "queue",
      );
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:reply"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();
      assert.lengthOf(steered, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([true, false])(
  "a skill message parked before the turn was ready runs next once it is (behind another: %s)",
  (behindAnother) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, layer, startFirstTurn, send, read, events } = yield* goalHarness(
          "own-turn-parked",
          undefined,
          ({ text }) => Effect.succeed(text.includes("$aso")),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          if (behindAnother) yield* send("queued", "queued", "queue");
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("turn-not-ready"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...turn, status: "pending" },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("skill"),
            threadId,
            messageId: MessageId.make("message:skill"),
            text: "list it using $aso",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
            createdBy: "user",
            creationSource: "web",
          });
          const parked = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
            projection.runs.find((run) => run.userMessageId === MessageId.make("message:skill")),
          );
          assert.equal((yield* parked)?.steerWhenReadyRunId, started[0]!.runId);

          const moved = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === MessageId.make("message:skill") &&
                event.payload.steerWhenReadyRunId === undefined,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
          yield* Fiber.join(moved);
          yield* worker.drain();

          assert.deepEqual(steered, []);
          assert.isUndefined((yield* parked)?.steerWhenReadyRunId);
          const rest = behindAnother ? ["queued"] : [];
          assert.deepEqual((yield* read(threadId)).queue, ["list it using $aso", ...rest]);

          const ended = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === started[0]!.runId &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: started[0]!.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(ended);
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const settled = yield* read(threadId);
          assert.deepEqual(settled.started, ["first", "list it using $aso"]);
          assert.deepEqual(settled.queue, rest);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("restarts the turn for a slash command sent as an explicit restart", () =>
  Effect.gen(function* () {
    const { started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("slash-restart", true);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-context"),
        threadId,
        messageId: MessageId.make("message:restart-context"),
        text: "/context",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.lengthOf(interrupted, 1);
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["first", "/context"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promotes a queued goal by stopping the running turn", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("goal-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("goal", "/goal ship it", "queue");
      const goalRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:goal"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: goalRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn for a goal an agent steers into it", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, read } = yield* goalHarness("goal-raw-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      // Agent sends carry a raw steer target and no delivery intent.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("goal"),
        threadId,
        messageId: MessageId.make("message:goal"),
        text: "/goal ship it",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

// A fresh message skips compaction as its own turn, which steering a running turn would not.
it.effect.each(["next", "/goal ship it", "fresh next"])(
  "promoting %s into a compaction stops it and sends it next",
  (promoted) =>
    Effect.gen(function* () {
      const { events, layer, send, read, started, steered, startFirstTurn } = yield* goalHarness(
        `compaction-promote-${promoted.length}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("compact", "/compact", "queue");
        yield* send("queued", "queued", "queue");
        yield* send("next", promoted, "queue", promoted.startsWith("fresh"));
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === started[0]!.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const compacting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== started[0]!.attemptId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: started[0]!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(compacting);
        const compactRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:compact"),
        )!;
        const nextRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:next"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: nextRun.id,
          targetRunId: compactRun.id,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === compactRun.id,
          ),
        );
        assert.deepEqual((yield* read(threadId)).queue, ["queued"]);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "/compact", promoted],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("stops a turn that is still starting when a goal is sent into it", () =>
  Effect.gen(function* () {
    const { cwd, layer, send, started } = yield* goalHarness("goal-during-start");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:goal-during-start");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:goal-during-start"),
        title: "Goal during start",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      // The stopped run's end starts the queue, which then needs one more drain.
      const goalStarting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.updated" && event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* send("first", "first", "auto");
      yield* send("goal", "/goal all tests pass", "auto");
      yield* worker.drain();
      yield* Fiber.join(goalStarting);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (text: string) =>
        projection.runs.find(
          (run) =>
            projection.messages.find((message) => message.id === run.userMessageId)?.text === text,
        )?.status;
      assert.equal(statusOf("first"), "interrupted");
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["/goal all tests pass"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn when a goal clear ends the goal driving it", () =>
  Effect.gen(function* () {
    const { events, layer, startFirstTurn, send, read, steered } =
      yield* goalHarness("goal-clear-active");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const providerThread = (yield* orchestrator.getThreadProjection(threadId))
        .providerThreads[0]!;
      const goalSeen = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-thread.updated" && event.payload.goal?.status === "active",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, {
        type: "provider_thread.updated",
        driver,
        providerThread: {
          ...providerThread,
          goal: { objective: "all tests pass", status: "active" },
        },
      });
      yield* Fiber.join(goalSeen);
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal clear"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a side chat that opens with /goal gets its context on the next question", () =>
  Effect.gen(function* () {
    const { events, layer, started, startFirstTurn } = yield* goalHarness("side-chat-goal");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentId = yield* startFirstTurn;
      const sideChatId = ThreadId.make("thread:side-chat-goal-child");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: parentId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const ask = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: sideChatId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const sideChatEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.threadId === sideChatId && matches(event)),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const running = yield* sideChatEvent(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const settled = yield* sideChatEvent(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      yield* ask("goal", "/goal clear");
      yield* worker.drain();
      yield* Fiber.join(running);
      const turn = (yield* orchestrator.getThreadProjection(sideChatId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: started[1]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* ask("question", "What is the main thread doing?");
      yield* worker.drain();

      const [first, goal, question] = started.map((turn) => turn.message.text);
      assert.deepEqual([first, goal], ["first", "/goal clear"]);
      assert.include(question, "You are in a side chat beside the main thread.");
      assert.include(question, "- User: first");
      assert.isTrue(question?.endsWith("What is the main thread doing?"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an agent's auto send steers past its own explicitly queued message", () =>
  Effect.gen(function* () {
    const name = "agent-auto-after-explicit-queue";
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const manager = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const send = (text: string, mode: "auto" | "queue") =>
        manager.sendToThread({
          projectId: ProjectId.make(`project:${name}`),
          threadId,
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          text,
          attachments: [],
          mode,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:sender"),
        });
      const later = yield* send("later", "queue");
      const now = yield* send("now", "auto");
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        {
          later: later.delivery,
          now: now.delivery,
          targetsRunningTurn: now.run.id === started[0]?.runId,
          adapterReceived: steered.map((text) => text.split("\n").at(-1)),
          queuedRunIds: projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => run.id),
        },
        {
          later: "queued",
          now: "steered",
          targetsRunningTurn: true,
          adapterReceived: ["now"],
          queuedRunIds: [later.run.id],
        },
      );
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

const launchNoticeId = MessageId.make("message:launch-notice");
const launchNoticeItemId = IdAllocator.derive.userTurnItem({ messageId: launchNoticeId });

const launchNoticeHarness = Effect.fn("launchNoticeHarness")(function* (
  name: string,
  options: {
    readonly refusesSteer?: "fails" | "declines" | undefined;
    readonly reportsSteerAcceptance?: boolean;
    readonly activeSteeringInterruptsTools?: boolean;
  } = {},
) {
  const requeuedIfUnread: Array<boolean | undefined> = [];
  const harness = yield* nextTurnSelectionHarness(
    name,
    false,
    true,
    Effect.void,
    true,
    undefined,
    (turn) =>
      Effect.gen(function* () {
        requeuedIfUnread.push(turn.requeuedIfUnread);
        const refusal = {
          driver,
          providerThreadId: turn.providerThread.id,
          providerTurnId: turn.providerTurnId,
        };
        if (options.refusesSteer === "fails") {
          return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
            ...refusal,
            cause: "connection reset",
          });
        }
        if (options.refusesSteer === "declines") {
          return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError(refusal);
        }
      }),
    [],
    true,
    {
      reportsSteerAcceptance: options.reportsSteerAcceptance ?? true,
      ...(options.activeSteeringInterruptsTools === undefined
        ? {}
        : { activeSteeringInterruptsTools: options.activeSteeringInterruptsTools }),
    },
  );
  const sendNotice = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("launch-notice"),
        threadId,
        messageId: launchNoticeId,
        text: "launch completed",
        notification: {
          source: { kind: "system", launchedThreadId: ThreadId.make("thread:launched") },
          outcome: "completed",
          summary: "Launched thread completed",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
    });
  const receipt = (threadId: ThreadId, status: "completed" | "cancelled") =>
    Queue.offer(harness.events, {
      type: "steer.updated",
      driver,
      threadId,
      runId: harness.started[0]!.runId,
      messageId: launchNoticeId,
      status,
    });
  const endTurn = (threadId: ThreadId, index: number) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const turn = harness.started[index]!;
      const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === turn.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.id === providerTurnId,
      )!;
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...providerTurn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
    });
  return { ...harness, requeuedIfUnread, sendNotice, receipt, endTurn };
});

const startedNotices = (started: ReadonlyArray<ProviderAdapter.ProviderAdapterV2TurnInput>) =>
  started.filter((turn) => turn.message.messageId === launchNoticeId).length;

it.effect.each([
  { receipt: "completed", refusesSteer: undefined, resent: 0, title: "read" },
  { receipt: null, refusesSteer: undefined, resent: 1, title: "never reported" },
  { receipt: "cancelled", refusesSteer: undefined, resent: 1, title: "dropped" },
  { receipt: null, refusesSteer: "fails", resent: 1, title: "refused" },
  { receipt: null, refusesSteer: "declines", resent: 1, title: "declined" },
] as const)(
  "a launch notice reaches a caller that stays in its turn: $title by the provider",
  ({ receipt, refusesSteer, resent, title }) =>
    Effect.gen(function* () {
      const harness = yield* launchNoticeHarness(`launch-notice-${title.replaceAll(" ", "-")}`, {
        refusesSteer,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* harness.startFirstTurn;
        yield* harness.sendNotice(threadId);
        // A refused steer is retried until its attempts run out.
        for (let attempt = 0; refusesSteer === "fails" && attempt < 5; attempt++) {
          yield* TestClock.adjust("2 seconds");
          yield* worker.drain();
        }
        assert.equal(harness.steered[0], "launch completed");
        assert.equal(harness.requeuedIfUnread[0], true);
        const sent = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          sent.turnItems.find((item) => item.id === launchNoticeItemId)?.status,
          "pending",
        );
        if (receipt !== null) yield* harness.receipt(threadId, receipt);
        const noticeRunning = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== harness.started[0]!.attemptId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const noticeStarting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === launchNoticeId &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* harness.endTurn(threadId, 0);
        if (resent > 0) {
          yield* Fiber.join(noticeStarting);
          yield* worker.drain();
          yield* Fiber.join(noticeRunning);
          yield* harness.endTurn(threadId, 1);
        }
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(startedNotices(harness.started), resent);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          resent > 0 ? ["completed", "completed"] : ["completed"],
        );
        const item = after.turnItems.find((candidate) => candidate.id === launchNoticeItemId);
        assert.equal(item?.type, "notification");
        assert.equal(item?.status, "completed");
        assert.deepEqual(steerNotices(after), []);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["unread", "read"] as const)(
  "holds an unread launch notice across Stop, and never repeats a read one: %s",
  (state) =>
    Effect.gen(function* () {
      const harness = yield* launchNoticeHarness(`launch-notice-stop-${state}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* harness.startFirstTurn;
        const runId = harness.started[0]!.runId;
        yield* harness.sendNotice(threadId);
        yield* harness.receipt(threadId, state === "read" ? "completed" : "cancelled");
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId,
          holdQueue: true,
        });
        yield* worker.drain();
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const stopped = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          stopped.runs.map((run) => [run.status, run.queueHeld === true]),
          state === "read"
            ? [["interrupted", false]]
            : [
                ["interrupted", false],
                ["queued", true],
              ],
        );
        assert.lengthOf(harness.started, 1);
        assert.deepEqual(steerNotices(stopped), []);
        if (state === "read") return;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* worker.drain();
        assert.equal(startedNotices(harness.started), 1);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("cancels an unread launch notice once its caller is archived", () =>
  Effect.gen(function* () {
    const harness = yield* launchNoticeHarness("launch-notice-archived");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.sendNotice(threadId);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId,
      });
      yield* recovery.reconcile("startup");
      yield* orchestrator.recoverDelegatedTasks;

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.turnItems.find((item) => item.id === launchNoticeItemId)?.status,
        "cancelled",
      );
      assert.lengthOf(after.runs, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

// A failed read must not use up the requeue's fixed command id, or the steer is lost for good.
it.effect.each([
  "the read fails twice",
  "the read keeps failing",
  "another turn starts before a read works",
  "an older server recorded the failure",
] as const)("requeues an unread steer later, or reports it in the end, when %s", (failure) =>
  Effect.gen(function* () {
    const steerId = MessageId.make("message:steer");
    const failsReads = failure !== "an older server recorded the failure";
    const givesUp = failure === "the read keeps failing";
    const overtaken = failure === "another turn starts before a read works";
    const clock = yield* Clock.Clock;
    let failedAt: { readonly now: number; readonly reads: number } | undefined;
    let failures = 0;
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `steering-requeue-${failure.replaceAll(" ", "-")}`,
      false,
      true,
      Effect.void,
      true,
      undefined,
      () => Effect.void,
      [],
      true,
      { reportsSteerAcceptance: true },
      (store) => ({
        ...store,
        getTurnItem: (input) => {
          if (
            failures === 0 ||
            input.itemId !== IdAllocator.derive.userTurnItem({ messageId: steerId })
          )
            return store.getTurnItem(input);
          // The last two attempts share an instant; the read after them closes the steer.
          const now = clock.currentTimeMillisUnsafe();
          failedAt = failedAt?.now === now ? { now, reads: failedAt.reads + 1 } : { now, reads: 1 };
          if (givesUp && failedAt.reads > 2) return store.getTurnItem(input);
          failures -= 1;
          return Effect.fail(
            new ProjectionStore.ProjectionStoreReadError({ threadId: input.threadId }),
          );
        },
      }),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: steerId,
        text: "late steer",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const unread = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "pending",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, {
        type: "steer.updated",
        driver,
        threadId,
        runId: first.runId,
        messageId: steerId,
        status: "pending",
      });
      yield* Fiber.join(unread);
      if (!failsReads) {
        yield* eventSink.commitRejectedCommand({
          commandId: CommandId.make(`command:unread-steer:${first.runId}:${steerId}`),
          threadId,
          commandType: "message.dispatch",
          rejectedAt: yield* DateTime.now,
          error: "Failed to read the thread.",
        });
      }
      if (failsReads) failures = givesUp || overtaken ? 1_000 : 2;
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      // The retry starts its delays after an async reaction, so keep the clock moving for it.
      const untilRetried = <E>(done: Fiber.Fiber<void, E>) =>
        Effect.raceFirst(
          Fiber.join(done),
          TestClock.adjust("10 seconds").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
        );
      if (givesUp) {
        const reported = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "turn-item.updated" && event.payload.type === "system_notice",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        assert.lengthOf(steerNotices(yield* orchestrator.getThreadProjection(threadId)), 0);
        yield* untilRetried(reported);
        assert.lengthOf(steerNotices(yield* orchestrator.getThreadProjection(threadId)), 1);
        assert.lengthOf(started, 1);
        return;
      }
      if (overtaken) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("next"),
          threadId,
          messageId: MessageId.make("message:next"),
          text: "next",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        assert.lengthOf(started, 2);
        const placed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.created" && event.payload.userMessageId === steerId) ||
              (event.type === "turn-item.updated" && event.payload.type === "system_notice"),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        failures = 0;
        yield* untilRetried(placed);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steerNotices(after), []);
        assert.equal(after.runs.find((run) => run.userMessageId === steerId)?.status, "queued");
        return;
      }
      if (failsReads) {
        // Nothing else asks again: no send, and no restart.
        const requeued = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === steerId &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* untilRetried(requeued);
      } else {
        yield* orchestrator.recoverDelegatedTasks;
      }
      yield* worker.drain();
      if (failsReads) assert.equal(failures, 0, "the injected reads failed");
      assert.deepEqual(
        started.map((entry) => entry.message.messageId),
        [MessageId.make("message:first"), steerId],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer declined after its message was requeued is not queued twice", () =>
  Effect.gen(function* () {
    const steerReached = yield* Deferred.make<void>();
    const decline = yield* Deferred.make<void>();
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-declined-after-requeue",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Deferred.succeed(steerReached, undefined).pipe(
          Effect.andThen(Deferred.await(decline)),
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
              }),
            ),
          ),
        ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const { runId } = started[0]!;
      const message = {
        type: "message.dispatch",
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "steer",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      } as const;
      yield* orchestrator.dispatch({
        ...message,
        commandId: CommandId.make("steer"),
        dispatchMode: { type: "steer_active", targetRunId: runId },
      });
      const steering = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerReached);
      yield* orchestrator.dispatch({
        ...message,
        commandId: CommandId.make(`command:unread-steer:${runId}:${message.messageId}`),
        steerFollowUpOfRunId: runId,
        dispatchMode: { type: "queue_after_active" },
      });
      yield* Deferred.succeed(decline, undefined);
      yield* Fiber.join(steering);
      yield* worker.drain();
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["running", "queued"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues a launch notice that a server restart left unread, once", () =>
  Effect.gen(function* () {
    const harness = yield* launchNoticeHarness("launch-notice-restart");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.sendNotice(threadId);
      yield* recovery.reconcile("startup");
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(
        after.runs.filter((run) => run.userMessageId === launchNoticeId && run.status === "queued"),
        1,
      );
      assert.lengthOf(harness.steered, 1);
      assert.deepEqual(steerNotices(after), []);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { because: "the provider reports no receipts", reportsSteerAcceptance: false },
  { because: "steering would interrupt tools", activeSteeringInterruptsTools: true },
  { because: "the turn waits on a question", question: true },
  { because: "the user holds the queue", heldQueue: true },
] as const)("queues a launch notice when $because", ({ because, ...row }) =>
  Effect.gen(function* () {
    const harness = yield* launchNoticeHarness(`launch-notice-${because.replaceAll(" ", "-")}`, {
      ...("reportsSteerAcceptance" in row
        ? { reportsSteerAcceptance: row.reportsSteerAcceptance }
        : {}),
      ...("activeSteeringInterruptsTools" in row
        ? { activeSteeringInterruptsTools: row.activeSteeringInterruptsTools }
        : {}),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      const first = harness.started[0]!;
      const now = yield* DateTime.now;
      if ("question" in row) {
        const requestId = RuntimeRequestId.make("request:launch-notice");
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:launch-notice:question"),
              type: "runtime-request.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: first.rootNodeId,
                providerTurnId: ProviderTurnId.make(`provider-turn:${first.attemptId}`),
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: (yield* orchestrator.getThreadProjection(threadId))
                    .providerSessions[0]!.id,
                },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
      }
      if ("heldQueue" in row) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("held"),
          threadId,
          messageId: MessageId.make("message:held"),
          text: "held",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const held = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:launch-notice:held"),
              type: "run.updated",
              threadId,
              runId: held.id,
              occurredAt: now,
              payload: { ...held, queueHeld: true },
            },
          ],
        });
      }
      yield* harness.sendNotice(threadId);

      assert.deepEqual(harness.steered, []);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === first.runId)?.status, "running");
      assert.equal(
        after.runs.find((run) => run.userMessageId === launchNoticeId)?.status,
        "queued",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { before: "nothing else" },
  { before: "the provider dropping it" },
  { before: "Stop" },
])("resends an accepted result unread at a restart once, unless stopped ($before)", ({ before }) =>
  Effect.gen(function* () {
    const stopped = before === "Stop";
    const harness = yield* launchNoticeHarness(
      `delegated-restart-receipt-${before.replaceAll(" ", "-")}`,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const threadId = yield* harness.startFirstTurn;
      const first = harness.started[0]!;
      const messageId = MessageId.make("message:unread-result");
      const taskId = NodeId.make("task:unread-result");
      const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const at = { threadId, runId: first.runId, occurredAt: now };
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            ...at,
            id: EventId.make("event:unread-result:cohort"),
            type: "run.updated",
            payload: {
              ...parentRun,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds: [taskId] },
              },
            },
          },
          {
            ...at,
            id: EventId.make("event:unread-result:task"),
            type: "subagent.updated",
            nodeId: taskId,
            payload: {
              id: taskId,
              threadId,
              runId: first.runId,
              parentNodeId: first.rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Review the change",
              title: "Review",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "claimed", observedByRunId: null },
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("unread-result"),
        threadId,
        messageId,
        text: "Delegated task completed",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();
      assert.deepEqual(harness.requeuedIfUnread, [true]);
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(accepted.subagents[0]?.completionDelivery?.state, "delivered");

      if (before === "the provider dropping it") {
        // The event for a later message proves the ingestor has handled the drop.
        const handled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === "provider-turn.updated"),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Queue.offer(harness.events, {
          type: "steer.updated",
          driver,
          threadId,
          runId: first.runId,
          messageId,
          status: "cancelled",
        });
        yield* Queue.offer(harness.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: accepted.providerTurns[0]!,
        });
        yield* Fiber.join(handled);
      }
      if (stopped) {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
      }

      for (let restart = 0; restart < 2; restart += 1) {
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
      }

      const after = yield* orchestrator.getThreadProjection(threadId);
      const cohort = after.runs.find((run) => run.id === first.runId)?.delegatedCompletion;
      if (stopped) {
        assert.isNull(cohort?.delivery ?? null);
      } else {
        assert.equal(cohort?.delivery?.generation, 2);
        assert.deepEqual(cohort?.delivery?.taskIds, [taskId]);
      }
      // Nothing stays pending for a later restart to find.
      assert.deepEqual(
        after.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
        [stopped ? "cancelled" : "interrupted"],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a person's steer still starts completed on a provider that reports receipts", () =>
  Effect.gen(function* () {
    const harness = yield* launchNoticeHarness("launch-notice-user-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      const messageId = MessageId.make("message:steer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "steer",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: harness.started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(harness.requeuedIfUnread, [undefined]);
      const sent = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        sent.turnItems.find((item) => item.type === "user_message" && item.messageId === messageId)
          ?.status,
        "completed",
      );
      yield* harness.endTurn(threadId, 0);
      assert.lengthOf(harness.started, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

const otherInstanceId = ProviderInstanceId.make("codex-other");

/**
 * A provider that accepts steers, then drops the ones it had not read when its turn is interrupted,
 * reporting them as Codex does: before the turn ends.
 */
const droppedSteerHarness = Effect.fn("droppedSteerHarness")(function* (
  name: string,
  options: { readonly receipts?: boolean } = {},
) {
  const unread: Array<MessageId> = [];
  let onInterrupt: Effect.Effect<void> = Effect.void;
  const harness = yield* nextTurnSelectionHarness(
    name,
    true,
    true,
    Effect.suspend(() => onInterrupt),
    true,
    undefined,
    (turn) =>
      Effect.sync(() => {
        unread.push(turn.message.messageId);
      }),
    [],
    true,
    {
      reportsSteerAcceptance: true,
      supportsRestartSteerReceipts: options.receipts ?? true,
      alsoInstance: otherInstanceId,
    },
  );
  const eventsOf = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    turn.modelSelection.instanceId === otherInstanceId ? harness.otherEvents : harness.events;
  const report = (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    messageIds: ReadonlyArray<MessageId>,
    status: "pending" | "completed",
  ) =>
    Effect.forEach(
      messageIds,
      (messageId) =>
        Queue.offer(eventsOf(turn), {
          type: "steer.updated",
          driver,
          threadId: turn.threadId,
          runId: turn.runId,
          messageId,
          status,
        }),
      { discard: true },
    );
  onInterrupt = Effect.suspend(() => report(harness.started.at(-1)!, unread.splice(0), "pending"));
  const send = (
    threadId: ThreadId,
    text: string,
    mode: "steer_active" | "restart_active",
    from: { readonly agent?: ThreadId; readonly instanceId?: ProviderInstanceId } = {},
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const restarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(text),
        threadId,
        messageId: MessageId.make(`message:${text}`),
        text,
        attachments: [],
        modelSelection:
          from.instanceId === undefined
            ? runSelection
            : { instanceId: from.instanceId, model: "test-model" },
        dispatchMode: { type: mode, targetRunId: harness.started[0]!.runId },
        ...(from.agent === undefined
          ? { createdBy: "user", creationSource: "web" }
          : { createdBy: "agent", creationSource: "mcp", senderThreadId: from.agent }),
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      if (mode === "restart_active") yield* Fiber.join(restarted);
    });
  const end = (
    threadId: ThreadId,
    status: "completed" | "interrupted" | "failed",
    failure = makeProviderFailure({ cause: "model error" }),
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const turn = harness.started.at(-1)!;
      const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === turn.runId &&
            event.payload.status === status,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.id === providerTurnId,
      )!;
      yield* Queue.offer(eventsOf(turn), {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...providerTurn, status, completedAt: yield* DateTime.now },
      });
      const terminal = {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        threadDisposition: "reusable",
      } as const;
      yield* Queue.offer(
        eventsOf(turn),
        status === "failed"
          ? {
              ...terminal,
              status,
              failure,
              failureItemOrdinal: 100,
            }
          : { ...terminal, status, failure: null },
      );
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
    });
  const sent = () => harness.started.map((turn) => turn.message.text);
  return { ...harness, report, send, end, sent };
});

const steerStatuses = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.inputIntent === "steer" ? [[item.text, item.status]] : [],
  );

it.effect("a restart carries the steers Codex dropped, in order, and never sends them again", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-carries-steers");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active", {
        agent: ThreadId.make("thread:worker"),
      });
      yield* harness.send(threadId, "two", "steer_active");
      assert.deepEqual(steerStatuses(yield* orchestrator.getThreadProjection(threadId)), [
        ["one", "completed"],
        ["two", "completed"],
      ]);

      yield* harness.send(threadId, "replacement", "restart_active");
      assert.lengthOf(harness.started, 2);
      const replacement = harness.started[1]!;
      assert.match(
        replacement.message.text,
        /thread:worker[^\n]*\n\none\n\nUser message:\ntwo\n\nreplacement$/,
      );
      assert.deepEqual(replacement.message.carriedSteerMessageIds, [
        MessageId.make("message:one"),
        MessageId.make("message:two"),
      ]);

      yield* harness.report(replacement, replacement.message.carriedSteerMessageIds!, "completed");
      yield* harness.end(threadId, "completed");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(harness.started, 2);
      assert.deepEqual(
        after.runs.map((run) => run.status),
        ["completed"],
      );
      assert.deepEqual(
        steerStatuses(after).filter(([text]) => text !== "replacement"),
        [
          ["one", "completed"],
          ["two", "completed"],
        ],
      );
      assert.deepEqual(steerNotices(after), []);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a second restart still carries a steer the first replacement never delivered", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-twice");
    yield* Effect.gen(function* () {
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, "again", "restart_active");
      yield* harness.send(threadId, "two", "steer_active");
      yield* harness.send(threadId, "last", "restart_active");
      assert.deepEqual(harness.sent(), ["first", "one\n\nagain", "one\n\ntwo\n\nlast"]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("runs a carried steer once more when the replacement ends without recording it", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-prompt-dropped");
    yield* Effect.gen(function* () {
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, "replacement", "restart_active");
      yield* harness.end(threadId, "interrupted");
      assert.deepEqual(harness.sent(), ["first", "one\n\nreplacement", "one"]);
      yield* harness.end(threadId, "completed");
      assert.lengthOf(harness.started, 3);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["before a restart", "after a restart"] as const)(
  "Stop %s closes a dropped steer with a notice instead of sending it",
  (when) =>
    Effect.gen(function* () {
      const harness = yield* droppedSteerHarness(`stop-${when.replaceAll(" ", "-")}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* harness.startFirstTurn;
        const runId = harness.started[0]!.runId;
        yield* harness.send(threadId, "one", "steer_active");
        if (when === "after a restart") {
          yield* harness.send(threadId, "replacement", "restart_active");
        }
        const turns = harness.started.length;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId,
        });
        yield* worker.drain();
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        // A receipt that arrives after Stop closed the steer changes nothing.
        yield* harness.report(harness.started[0]!, [MessageId.make("message:one")], "completed");
        yield* worker.drain();

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(harness.started, turns);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          ["interrupted"],
        );
        assert.deepEqual(
          steerStatuses(after).filter(([text]) => text === "one"),
          [["one", "cancelled"]],
        );
        assert.lengthOf(steerNotices(after), 1);
        assert.include(steerNotices(after)[0], 'Resend it if needed: "one"');
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { title: "a slash command", replacement: "/review", receipts: true },
  { title: "a provider without prompt receipts", replacement: "replacement", receipts: false },
] as const)("$title restarts alone and leaves the dropped steer to run next", (scenario) =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness(
      `restart-alone-${scenario.receipts ? "command" : "no-receipts"}`,
      scenario,
    );
    yield* Effect.gen(function* () {
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, scenario.replacement, "restart_active");
      yield* harness.end(threadId, "completed");
      assert.deepEqual(harness.sent(), ["first", scenario.replacement, "one"]);
      assert.isUndefined(harness.started[1]!.message.carriedSteerMessageIds);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a restart on another provider hands a dropped steer over once", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-other-provider");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, "replacement", "restart_active", {
        instanceId: otherInstanceId,
      });
      assert.lengthOf(harness.started, 2);
      const switched = harness.started[1]!;
      assert.equal(switched.modelSelection.instanceId, otherInstanceId);
      assert.lengthOf(switched.message.text.match(/^one$/gm) ?? [], 1);
      yield* harness.end(threadId, "completed");
      assert.lengthOf(harness.started, 2);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        steerStatuses(after).filter(([text]) => text === "one"),
        [["one", "completed"]],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a slash command restart on another provider leaves the dropped steer to run next", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-other-provider-command");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, "/review", "restart_active", { instanceId: otherInstanceId });
      // The command's prompt carries no history, so nothing has given the steer to a provider yet.
      assert.equal(harness.started[1]!.message.text, "/review");
      assert.deepEqual(
        steerStatuses(yield* orchestrator.getThreadProjection(threadId)).filter(
          ([text]) => text === "one",
        ),
        [["one", "pending"]],
      );
      yield* harness.end(threadId, "completed");
      assert.lengthOf(harness.started, 3);
      assert.lengthOf(harness.started[2]!.message.text.match(/^one$/gm) ?? [], 1);
      yield* harness.end(threadId, "completed");
      assert.lengthOf(harness.started, 3);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("history a slash command deferred does not repeat the steers that run next", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("restart-other-provider-two-steers");
    yield* Effect.gen(function* () {
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.send(threadId, "two", "steer_active");
      yield* harness.send(threadId, "/review", "restart_active", { instanceId: otherInstanceId });
      yield* harness.end(threadId, "completed");
      yield* harness.end(threadId, "completed");
      yield* harness.end(threadId, "completed");
      const prompts = harness.started.slice(1).map((turn) => turn.message.text);
      assert.lengthOf(prompts, 3);
      assert.include(prompts[1], "first");
      assert.deepEqual(
        ["one", "two"].map((text) =>
          prompts.map((prompt) => prompt.match(new RegExp(`^${text}$`, "gm"))?.length ?? 0),
        ),
        [
          [0, 1, 0],
          [0, 0, 1],
        ],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { format: "legacy", positions: [1, null], expected: ["before", "steer", "after"] },
  { format: "current", positions: [], expected: ["before", "steer", "after"] },
  { format: "mixed", positions: [undefined, 1], expected: ["before", "steer", "after"] },
  {
    format: "manually reordered legacy",
    positions: [1, 3, 2],
    expected: ["before", "steer", "last", "after"],
  },
])("restores an unread steer among $format queue positions", ({ format, positions, expected }) =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness(`restore-steer-${format.replaceAll(" ", "-")}`);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      const queue = (text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* queue("before");
      yield* harness.send(threadId, "steer", "steer_active");
      yield* queue("after");
      if (positions.length === 3) yield* queue("last");
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: runs
          .filter((run) => run.status === "queued")
          .flatMap((run, index) => {
            const queuePosition = positions[index];
            return queuePosition === undefined
              ? []
              : [
                  {
                    id: EventId.make(`event:old-queue-position:${run.id}`),
                    type: "run.updated" as const,
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, queuePosition },
                  },
                ];
          }),
      });
      yield* harness.report(harness.started[0]!, [MessageId.make("message:steer")], "pending");
      yield* harness.end(threadId, "failed");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        recovered.runs
          .filter((run) => run.status === "queued")
          .toSorted(
            (left, right) =>
              (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
          )
          .map((run) => run.userMessageId),
        expected.map((text) => MessageId.make(`message:${text}`)),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a steer a failed turn dropped waits in the held queue, once", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("failed-turn-drops-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      yield* harness.report(harness.started[0]!, [MessageId.make("message:one")], "pending");
      yield* harness.end(threadId, "failed");
      yield* orchestrator.recoverDelegatedTasks;
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => [run.userMessageId, run.status, run.queueHeld === true]),
        [
          ["message:first", "failed", false],
          ["message:one", "queued", true],
        ],
      );
      assert.deepEqual(harness.sent(), ["first"]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("an edit that rewinds a turn does not send the steer the turn dropped", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("rewind-dropped-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "one", "steer_active");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const steer = projection.turnItems.find(
        (item) => item.type === "user_message" && item.text === "one",
      )!;
      const now = yield* DateTime.now;
      // The rewind commits before anything has placed the steer.
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:rewind:steer"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: { ...steer, status: "pending", completedAt: null },
          },
          {
            id: EventId.make("event:rewind:run"),
            type: "run.updated",
            threadId,
            runId: projection.runs[0]!.id,
            occurredAt: now,
            payload: { ...projection.runs[0]!, status: "rolled_back", completedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("edited"),
        threadId,
        messageId: MessageId.make("message:edited"),
        text: "edited",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        after.messages
          .filter((message) => message.role === "user")
          .map(({ text, runId }) => [
            text,
            after.runs.find((run) => run.id === runId)?.status === "rolled_back",
          ]),
        [
          ["first", true],
          ["one", true],
          ["edited", false],
        ],
      );
      assert.deepEqual(steerStatuses(after), [["one", "cancelled"]]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("rewinding a failed turn discards its steer and keeps what the user queued", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("rewind-failed-turn");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* harness.startFirstTurn;
      const send = (text: string, type: "queue_after_active" | "start_immediately") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type },
          createdBy: "user",
          creationSource: "web",
        });
      yield* harness.send(threadId, "one", "steer_active");
      yield* send("later", "queue_after_active");
      yield* harness.report(harness.started[0]!, [MessageId.make("message:one")], "pending");
      yield* harness.end(threadId, "failed");

      const failed = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (projection: typeof failed, text: string) =>
        projection.runs.find((run) => run.userMessageId === `message:${text}`)?.status;
      assert.equal(statusOf(failed, "one"), "queued");
      const start = failed.checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0)!;
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make("rewind"),
        threadId,
        scopeId: start.scopeId,
        checkpointId: start.id,
      });
      yield* worker.drain();
      const rewound = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        ["first", "one", "later"].map((text) => statusOf(rewound, text)),
        ["rolled_back", "cancelled", "queued"],
      );

      yield* send("edited", "start_immediately");
      yield* worker.drain();
      yield* harness.end(threadId, "completed");
      yield* harness.end(threadId, "completed");
      assert.deepEqual(harness.sent(), ["first", "edited", "later"]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { rewound: "the first turn", then: "an edit", resets: true, sent: ["edited", "later"] },
  { rewound: "a later turn", then: "an edit", resets: true, sent: ["edited", "later"] },
  { rewound: "the first turn", then: "Send now", resets: true, sent: ["later"] },
  { rewound: "the first turn", then: "the reset", resets: true, sent: ["later"] },
  { rewound: "the first turn", then: "an edit", resets: false, sent: ["edited", "later"] },
] as const)(
  "rewinding $rewound after a usage limit holds the queue until $then (reported reset: $resets)",
  ({ resets, ...row }) =>
    Effect.gen(function* () {
      const later = row.rewound === "a later turn";
      const harness = yield* droppedSteerHarness(
        `rewind-limit-${later}-${resets}-${row.then.replaceAll(" ", "-")}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* harness.startFirstTurn;
        const send = (text: string, type: "queue_after_active" | "start_immediately") =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              modelSelection: runSelection,
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.andThen(worker.drain()));
        if (later) {
          yield* harness.end(threadId, "completed");
          yield* send("second", "start_immediately");
        }
        yield* send("later", "queue_after_active");
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 2 }));
        yield* harness.end(threadId, "failed", {
          class: "usage_limit",
          message: "Usage limit reached",
          code: null,
          retryable: null,
          ...(resets ? { resetAt } : {}),
        });
        const before = harness.sent();
        const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
        const target = checkpoints.find(
          (checkpoint) => checkpoint.ordinalWithinScope === (later ? 1 : 0),
        )!;
        yield* orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("rewind"),
          threadId,
          scopeId: target.scopeId,
          checkpointId: target.id,
        });
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.deepEqual(harness.sent(), before);

        if (row.then === "an edit") {
          yield* send("edited", "start_immediately");
          yield* harness.end(threadId, "completed");
        } else if (row.then === "Send now") {
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("send-now"),
            threadId,
            runId: runs.find((run) => run.userMessageId === "message:later")!.id,
          });
        } else {
          yield* TestClock.adjust("2 hours");
          yield* orchestrator.resumeQueuedRuns;
        }
        yield* worker.drain();
        assert.deepEqual(harness.sent(), [...before, ...row.sent]);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("a guest's message sent again after its turn failed stays the guest's", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("guest-steer-again");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* harness.startFirstTurn;
      const shareId = GuestShareId.make("share:steer");
      const guestMessageId = GuestMessageId.make("guest-message:steer");
      yield* orchestrator.dispatch({
        type: "thread.guest-share.open",
        commandId: CommandId.make("open"),
        threadId,
        shareId,
        host: "env.t3.test",
        expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-share.redeem",
        commandId: CommandId.make("redeem"),
        threadId,
        shareId,
        guestName: "Sam",
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make("submit"),
        threadId,
        shareId,
        guestMessageId,
        text: "guest words",
      });
      const messageId = MessageId.make("message:guest");
      const runId = harness.started[0]!.runId;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("guest"),
        threadId,
        messageId,
        guestMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* harness.send(threadId, "own", "steer_active");
      const stored = Effect.map(orchestrator.getThreadProjection(threadId), ({ messages }) =>
        messages.map(({ id, text, context }) => ({ id, text, guest: context?.guest })),
      );
      const guestRow = (yield* stored).find((message) => message.id === messageId)!;
      assert.equal(guestRow.guest?.name, "Sam");

      yield* harness.report(
        harness.started[0]!,
        [messageId, MessageId.make("message:own")],
        "pending",
      );
      yield* harness.end(threadId, "failed");
      const after = yield* stored;
      assert.deepEqual(
        after.find((message) => message.id === messageId),
        guestRow,
      );
      assert.isUndefined(after.find((message) => message.id === "message:own")?.guest);

      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === messageId,
      )!;
      assert.equal(queued.status, "queued");
      const edit = yield* Effect.exit(
        orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit"),
          threadId,
          runId: queued.id,
          text: "other words",
        }),
      );
      assert.equal(edit._tag, "Failure");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: queued.id,
      });
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        thread.guestShare?.messages.map((message) => message.status),
        ["dismissed"],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a client's follow-up cannot put a guest's name on other words", () =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness("guest-follow-up-claim");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.send(threadId, "guest words", "steer_active");
      yield* harness.send(threadId, "own", "steer_active");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const guestMessage = projection.messages.find((message) => message.text === "guest words")!;
      const guest = {
        guestMessageId: GuestMessageId.make("guest-message:claim"),
        name: "Sam",
        text: "guest words",
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:guest-message"),
            type: "message.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...guestMessage, context: { version: 1, records: [], guest } },
          },
        ],
      });
      const runId = harness.started[0]!.runId;
      for (const [index, messageId] of [
        guestMessage.id,
        MessageId.make("message:own"),
        MessageId.make("message:new"),
      ].entries()) {
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`claim-${index}`),
            threadId,
            messageId,
            steerFollowUpOfRunId: runId,
            text: "forged",
            context: { version: 1, records: [], guest },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.exit);
      }
      const named = (yield* orchestrator.getThreadProjection(threadId)).messages.filter(
        (message) => message.context?.guest !== undefined,
      );
      assert.deepEqual(
        named.map(({ id, text }) => [id, text]),
        [[guestMessage.id, "guest words"]],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a launch notice a rewound turn never read still reaches the caller", () =>
  Effect.gen(function* () {
    const harness = yield* launchNoticeHarness("launch-notice-rewound");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* harness.sendNotice(threadId);
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      // The rewind commits before anything has placed the notice.
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:rewind:run"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "rolled_back", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      // The run's end places the notice under this lock.
      yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
      const after = yield* orchestrator.getThreadProjection(threadId);
      const resent = after.runs.find((candidate) => candidate.userMessageId === launchNoticeId);
      assert.isDefined(resent);
      assert.notEqual(resent.status, "cancelled");
      assert.notEqual(
        after.turnItems.find((item) => item.id === launchNoticeItemId)?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { crash: "before the restart", carried: false, recorded: false, sentAgain: 1 },
  { crash: "after the restart was recorded", carried: true, recorded: true, sentAgain: 0 },
  { crash: "before the restart was recorded", carried: true, recorded: false, sentAgain: 1 },
])("a server crash $crash sends the dropped steer again $sentAgain times", (row) =>
  Effect.gen(function* () {
    const harness = yield* droppedSteerHarness(`crash-${row.crash.replaceAll(" ", "-")}`);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = yield* harness.startFirstTurn;
      const steerId = MessageId.make("message:one");
      const reported = (status: "pending" | "completed") =>
        Effect.gen(function* () {
          const stored = yield* eventSink
            .stream({
              threadId,
              afterSequence: yield* eventSink.latestSequence({ threadId }),
              eventType: "turn-item.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "user_message" &&
                  event.payload.messageId === steerId &&
                  event.payload.status === status,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* harness.report(harness.started.at(-1)!, [steerId], status);
          yield* Fiber.join(stored);
        });
      yield* harness.send(threadId, "one", "steer_active");
      if (row.carried) yield* harness.send(threadId, "replacement", "restart_active");
      else yield* reported("pending");
      if (row.recorded) yield* reported("completed");
      const before = harness.started.length;

      yield* recovery.reconcile("startup");
      // A second crash repeats the recovery.
      yield* orchestrator.recoverDelegatedTasks;
      yield* recovery.reconcile("startup");
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      const after = yield* orchestrator.getThreadProjection(threadId);
      const own = after.runs.filter((run) => run.userMessageId === steerId);
      assert.lengthOf(own, row.sentAgain);
      assert.isAtMost(harness.started.length, before + 1);
      assert.deepEqual(steerNotices(after), []);
    }).pipe(Effect.provide(harness.layer));
  }),
);
