import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  type ScheduledTask,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

import {
  idleCompactionWindow,
  isStaleReturnCompaction,
  type IdleCompactionRecords,
} from "./IdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const noScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
  findSettled: () => Effect.succeed(null),
});

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

function seedEvents(data: IdleCompactionRecords): Array<OrchestrationV2DomainEvent> {
  const event = { threadId: data.thread.id, occurredAt: at() };
  return [
    { ...event, id: EventId.make("seed:thread"), type: "thread.created", payload: data.thread },
    ...data.providerThreads.map((payload): OrchestrationV2DomainEvent => ({
      ...event,
      id: EventId.make(`seed:${payload.id}`),
      type: "provider-thread.updated",
      payload,
    })),
    ...data.messages.map((payload): OrchestrationV2DomainEvent => ({
      ...event,
      id: EventId.make(`seed:${payload.id}`),
      type: "message.updated",
      payload,
    })),
    ...data.runs.map((payload): OrchestrationV2DomainEvent => ({
      ...event,
      id: EventId.make(`seed:${payload.id}`),
      type: "run.created",
      runId: payload.id,
      payload,
    })),
    ...data.providerTurns.map((payload): OrchestrationV2DomainEvent => ({
      ...event,
      id: EventId.make(`seed:${payload.id}`),
      type: "provider-turn.updated",
      payload,
    })),
    ...data.turnItems.map((payload): OrchestrationV2DomainEvent => ({
      ...event,
      id: EventId.make(`seed:${payload.id}`),
      type: "turn-item.updated",
      payload,
    })),
  ];
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads or models, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();

    const remodeled = records(cache);
    remodeled.thread = {
      ...remodeled.thread,
      modelSelection: { ...remodeled.thread.modelSelection, model: "claude-haiku-4-5" },
    };
    expect(idleCompactionWindow(remodeled, NOW_MS)).toBeNull();

    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("still compacts while a delegated child thread runs on its own", () => {
    const delegating = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    delegating.turnItems = [
      {
        id: TurnItemId.make("delegate-item"),
        threadId,
        runId,
        nodeId: NodeId.make("delegate-node"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Implement the feature",
        startedAt: at(-MINUTE_MS),
        completedAt: null,
        updatedAt: at(-MINUTE_MS),
        type: "subagent",
        subagentId: NodeId.make("delegate-node"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("delegate-child"),
        prompt: "Implement the feature",
        result: null,
      },
    ];
    expect(idleCompactionWindow(delegating, NOW_MS)?.runId).toBe(runId);
  });
});

/** A conversation on another provider, then a fresh-session schedule run on Claude. */
function scheduledFreshRunAfterConversation(
  usage: Parameters<typeof records>[0],
): IdleCompactionRecords {
  const data = records(usage);
  const conversationId = ProviderThreadId.make("conversation-provider-thread");
  const codex = ProviderInstanceId.make("codex");
  const messageId = MessageId.make("message-2");
  const scheduledTaskId = ScheduledTaskId.make("task-1");
  const conversation = data.runs[0]!;
  const session = data.providerThreads[0]!;
  const scheduledRun = {
    ...conversation,
    id: RunId.make("run-2"),
    ordinal: 2,
    userMessageId: messageId,
    freshContext: true,
  };
  return {
    ...data,
    runs: [
      { ...conversation, providerInstanceId: codex, providerThreadId: conversationId },
      scheduledRun,
    ],
    messages: [
      ...data.messages,
      { ...data.messages[0]!, id: messageId, runId: scheduledRun.id, scheduledTaskId },
    ],
    providerThreads: [
      {
        ...session,
        id: conversationId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codex,
        ownerNodeId: null,
      },
      { ...session, ownerNodeId: null, firstRunOrdinal: 2, lastRunOrdinal: 2 },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-1"),
        type: "user_message",
        threadId,
        runId: scheduledRun.id,
        nodeId: scheduledRun.rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(-MINUTE_MS),
        completedAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
        createdBy: "agent",
        creationSource: "server",
        messageId,
        scheduledTaskId,
        inputIntent: "turn_start",
        text: "Check the build",
        attachments: [],
      },
    ],
  };
}

function completedRunRuntime(
  data: IdleCompactionRecords,
  input: {
    readonly hasUnsettledCheckpointCapture: () => Effect.Effect<boolean>;
    readonly onDispatch: () => void;
    readonly owesBackgroundWake?: boolean;
  },
) {
  return Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: EventSink.reactorEventsOf(() =>
        Stream.make({
          id: EventId.make("run-completed"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: at(),
          payload: data.runs[0]!,
        }),
      ),
      dispatch: () =>
        Effect.sync(() => {
          input.onDispatch();
          return { sequence: 1, storedEvents: [] };
        }),
      hasUnsettledCheckpointCapture: input.hasUnsettledCheckpointCapture,
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: () => Effect.succeed(data.thread),
      getThreadRecords: () =>
        Effect.succeed({
          ...data,
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        }),
      getMessagesById: () => Effect.succeed(new Map()),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        idleCompaction: "beforeCacheExpires",
      }),
    }),
    noScheduledTasks,
    BackgroundCompactionService.layer,
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      get: () =>
        Effect.succeedSome({
          owesBackgroundWake: () => Effect.succeed(input.owesBackgroundWake === true),
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
    }),
  );
}

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "off", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "onReturn", override: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", enabled: false, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "claudeAgent", instance: "custom-claude", reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamReactorEvents: EventSink.reactorEventsOf(() =>
              Stream.make({
                id: EventId.make("idle-completed"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              }),
            ),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () =>
              Effect.sync(() => {
                historyReads++;
                return data;
              }),
            getMessagesById: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
          noScheduledTasks,
          BackgroundCompactionService.layer,
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamReactorEvents: EventSink.reactorEventsOf(() =>
            Stream.make(completed(laterRun), completed(earlierRun)).pipe(
              Stream.ensuring(Deferred.succeed(streamDone, undefined)),
            ),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed(false),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
          getMessagesById: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
        noScheduledTasks,
        BackgroundCompactionService.layer,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(9 * MINUTE_MS);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect("waits for the turn-end checkpoint before compacting inside the lead window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      let captureChecks = 0;
      let dispatches = 0;
      // The run completed with under two minutes of warm cache left, so the deadline is now.
      const dependencies = completedRunRuntime(records({ cacheExpiresInMs: MINUTE_MS }), {
        hasUnsettledCheckpointCapture: () => Effect.sync(() => ++captureChecks > 0),
        onDispatch: () => dispatches++,
      });
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* TestClock.adjust(0);
      }).pipe(Effect.provide(dependencies));
      // Dispatching now spends the run's one idempotent command id while dispatch still treats
      // the run as busy, so the compaction never starts once the checkpoint lands.
      expect(captureChecks).toBe(1);
      expect(dispatches).toBe(0);
    }),
  );

  it.effect("waits for a background copy still being prepared for the same provider thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      let dispatches = 0;
      // The idle window is already open.
      const dependencies = completedRunRuntime(records({ cacheExpiresInMs: 2 * MINUTE_MS }), {
        hasUnsettledCheckpointCapture: () => Effect.succeed(false),
        onDispatch: () => dispatches++,
      });
      yield* Effect.gen(function* () {
        const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
        const start = { appThreadId: threadId, providerThreadId };
        expect(yield* compactions.reserve(start)).toBe(true);
        expect(
          yield* compactions.begin(start, {
            ...start,
            providerSessionId: ProviderSessionId.make("provider-session"),
            providerInstanceId: instanceId,
            sourceNativeThreadId: "native-thread",
            modelSelection,
            requiresUnpinnedHead: true,
            usedTokensAtCut: 250_000,
          }),
        ).toBe(true);
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* TestClock.adjust(MINUTE_MS);
        // A foreground compaction now would duplicate the copy and discard it when it lands.
        expect(dispatches).toBe(0);
        // The copy failed, so the idle timer falls back to a plain `/compact`, once.
        yield* compactions.dropWhere(() => true);
        yield* TestClock.adjust(0);
        expect(dispatches).toBe(1);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    { label: "sends it while a command runs", kind: "command", owes: false, dispatches: 1 },
    { label: "holds it for an owed wake", kind: "command", owes: true, dispatches: 0 },
    { label: "holds it for a subagent", kind: "background_task", owes: false, dispatches: 0 },
  ] as const)("$label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      let dispatches = 0;
      const base = records({ cacheExpiresInMs: MINUTE_MS });
      const dependencies = completedRunRuntime(
        {
          ...base,
          providerThreads: base.providerThreads.map((providerThread) => ({
            ...providerThread,
            providerSessionId: ProviderSessionId.make("provider-session"),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: test.kind }],
          })),
        },
        {
          hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          onDispatch: () => dispatches++,
          owesBackgroundWake: test.owes,
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* TestClock.adjust(0);
      }).pipe(Effect.provide(dependencies));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  // The service checks eligibility from a snapshot, then dispatches; a Snooze or Settle that
  // commits in between must not be undone by the stale /compact. After a fresh-session schedule
  // run, the /compact would hand the other provider's conversation to an empty session.
  it.effect.each([
    { label: "the user left alone", seed: records, command: null },
    {
      label: "the user snoozed",
      seed: records,
      command: { type: "thread.snooze", snoozedUntil: DateTime.formatIso(at(60 * MINUTE_MS)) },
    },
    { label: "the user settled", seed: records, command: { type: "thread.settle" } },
    {
      label: "whose conversation is on another provider than its last scheduled run",
      seed: scheduledFreshRunAfterConversation,
      command: null,
    },
    // Losing this override lets a merged PR settle the thread over an open question.
    {
      label: "the user un-settled",
      seed: records,
      command: { type: "thread.unsettle", reason: "user" },
    },
  ] as const)("rechecks an idle compaction on a thread $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const adapterFor = (driver: string) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      });
      const adapters = [adapterFor("claudeAgent"), adapterFor("codex")] as unknown as Parameters<
        typeof ProviderAdapterRegistry.layerFromAdapters
      >[0];
      const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "idle-compaction-stale" },
        ProviderAdapterRegistry.layerFromAdapters(adapters),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const data = test.seed({ cacheExpiresInMs: 2 * MINUTE_MS });
        const latestRunId = data.runs.at(-1)!.id;
        yield* sink.write({ events: seedEvents(data) });
        if (test.command !== null) {
          yield* orchestrator.dispatch({
            ...test.command,
            threadId,
            commandId: CommandId.make("user-action"),
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:idle-compact:${threadId}:${latestRunId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${latestRunId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(
          data.runs.length +
            (test.label === "the user left alone" || test.label === "the user un-settled" ? 1 : 0),
        );
        if (test.command?.type === "thread.snooze")
          expect(after.thread.snoozedUntil).not.toBeNull();
        if (test.command?.type === "thread.settle")
          expect(after.thread.settledOverride).toBe("settled");
        if (test.command?.type === "thread.unsettle")
          expect(after.thread.settledOverride).toBe("active");
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    // The timer for the cache expiry still waits.
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, waits: true, dispatches: 0 },
    {
      label: "after expiry, but another task continues the thread while the cache is warm",
      nextRunInMs: 6 * 60 * MINUTE_MS,
      otherTaskNextRunInMs: 30 * MINUTE_MS,
      waits: true,
      dispatches: 0,
    },
    {
      label: "after the cache expires, unless idle threads wait for the user to return",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      mode: "onReturn",
      dispatches: 0,
    },
    {
      label: "after expiry and the completed one-time task has no next run",
      nextRunInMs: 60 * MINUTE_MS,
      once: "retained",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "after expiry and the completed one-time task was removed",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "unknown because a webhook starts it, though another task runs after expiry",
      nextRunInMs: 60 * MINUTE_MS,
      webhook: true,
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      waits: true,
      dispatches: 0,
    },
    {
      label: "absent after the only one-time task finishes",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      waits: true,
      dispatches: 0,
    },
    {
      label: "after expiry, but its checkpoint is still capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after expiry, and its capture committed before the effect settled",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session",
      waits: true,
      dispatches: 0,
    },
  ] as const)("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const task: ScheduledTask = {
        id: taskId,
        title: "Daily check",
        prompt: "Check the build",
        enabled: true,
        schedule: { type: "interval", everyMs: test.nextRunInMs },
        projectId: data.thread.projectId,
        threadId,
        sendMode: "queue",
        threadMode: "threadMode" in test ? test.threadMode : "continue",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: DateTime.formatIso(at(-MINUTE_MS)),
        updatedAt: DateTime.formatIso(at()),
        lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
        nextRunAt: DateTime.formatIso(at(test.nextRunInMs)),
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: 1,
      };
      const tasks = [task];
      if ("otherTaskNextRunInMs" in test) {
        tasks.push({
          ...task,
          id: ScheduledTaskId.make("task-2"),
          schedule: { type: "interval", everyMs: test.otherTaskNextRunInMs },
          nextRunAt: DateTime.formatIso(at(test.otherTaskNextRunInMs)),
        });
      }
      if ("once" in test) {
        tasks[0] = {
          ...task,
          schedule: { type: "once", runAt: DateTime.formatIso(at(-MINUTE_MS)) },
          nextRunAt: null,
        };
        if (test.once === "removed") tasks.shift();
      }
      if ("webhook" in test) {
        tasks[0] = { ...task, schedule: { type: "webhook", signature: null }, nextRunAt: null };
      }
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamReactorEvents: EventSink.reactorEventsOf(() =>
            Stream.make({
              id: EventId.make("scheduled-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
          ),
          dispatch: () =>
            Effect.sync(() => {
              dispatches++;
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed("capturing" in test),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: () => Effect.succeed(data),
          getMessagesById: () =>
            Effect.succeed(new Map(data.messages.map((message) => [message.id, message]))),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "mode" in test ? test.mode : "beforeCacheExpires",
          }),
        }),
        BackgroundCompactionService.layer,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks }),
          findSettled: (id) => Effect.succeed(tasks.find((task) => task.id === id) ?? null),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        if ("waits" in test) yield* TestClock.adjust(0);
        else yield* Deferred.await(done);
      }).pipe(Effect.scoped, Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  // The client offers this /compact from its own copy of the thread, which is behind while it
  // syncs. A /compact that failed reports no usage, so the conversation is still large and cold.
  it.effect.each([
    { label: "another device kept the cache warm", usage: {}, compacts: false },
    { label: "a run is under way", usage: { idleMs: 80 * MINUTE_MS }, busy: true, compacts: false },
    {
      label: "another device already compacted",
      usage: { idleMs: 80 * MINUTE_MS, usedTokens: 40_000 },
      text: "/compact",
      compacts: false,
    },
    {
      label: "the last /compact failed",
      usage: { idleMs: 80 * MINUTE_MS },
      text: "/compact",
      compacts: true,
    },
    { label: "the cache expired", usage: { idleMs: 80 * MINUTE_MS }, compacts: true },
    { label: "the last run reported no usage", usage: null, compacts: true },
  ] as const)("on return, when $label, compacting is $compacts", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      };
      const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "return-compaction-stale" },
        ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
          typeof ProviderAdapterRegistry.layerFromAdapters
        >[0]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const data = records();
        const attemptId = RunAttemptId.make("attempt-1");
        const idleMs = test.usage?.idleMs ?? MINUTE_MS;
        const run = {
          ...data.runs[0]!,
          activeAttemptId: attemptId,
          completedAt: "busy" in test ? null : at(-idleMs),
          status: "busy" in test ? ("running" as const) : ("completed" as const),
        };
        const turn = { ...data.providerTurns[0]!, runAttemptId: attemptId };
        const seed = {
          ...data,
          runs: [run],
          messages: [{ ...data.messages[0]!, text: "text" in test ? test.text : "Explain" }],
          providerTurns: [
            test.usage === null
              ? { ...turn, tokenUsage: undefined }
              : {
                  ...turn,
                  tokenUsage: {
                    usedTokens: "usedTokens" in test.usage ? test.usage.usedTokens : 250_000,
                    updatedAt: DateTime.formatIso(at(-idleMs)),
                  },
                },
          ],
        };
        yield* sink.write({
          events: [
            ...seedEvents(seed),
            {
              id: EventId.make("return:attempt"),
              type: "run-attempt.created",
              threadId,
              runId,
              occurredAt: at(-idleMs),
              payload: {
                id: attemptId,
                runId,
                attemptOrdinal: 1,
                rootNodeId: turn.nodeId,
                providerInstanceId: instanceId,
                providerThreadId,
                providerTurnId: turn.id,
                reason: "initial",
                status: "busy" in test ? "running" : "completed",
                startedAt: at(-idleMs),
                completedAt: "busy" in test ? null : at(-idleMs),
              },
            },
          ],
        });
        const stored = yield* orchestrator.getThreadProjection(threadId);
        expect(isStaleReturnCompaction(stored, NOW_MS)).toBe(!test.compacts);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("return-compact"),
          messageId: MessageId.make("return-compact"),
          threadId,
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          idleCompaction: "onReturn",
          dispatchMode: { type: "queue_after_active" },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(test.compacts ? 2 : 1);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );
});
