import { expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  canonicalJsonDigest,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderSessionId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AgentScope } from "@t3tools/shared/AgentScope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "./testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // A client cannot claim a linked environment's origin, or a parent there.
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    launchedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
    },
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    // Nor a workflow run it is a step of.
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("launchedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it("drops the thread a client says it acted for", () => {
  const forged = {
    environmentId: EnvironmentId.make("environment:elsewhere"),
    threadId: ThreadId.make("thread:elsewhere"),
    title: "Somewhere else",
  };
  const commandId = CommandId.make("command:thread-management:forged");
  const threadId = ThreadId.make("thread:thread-management:forged");
  const runId = RunId.make("run:thread-management:forged");
  const commands: ReadonlyArray<OrchestrationV2Command> = [
    {
      type: "message.dispatch",
      commandId,
      threadId,
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Hello",
      attachments: [],
      dispatchMode: { type: "restart_active", targetRunId: runId },
      createdBy: "agent",
      creationSource: "web",
      senderThreadId: forged.threadId,
      linkedSender: forged,
      scheduledTaskId: ScheduledTaskId.make("task:forged"),
    },
    {
      type: "runtime-request.respond",
      commandId,
      threadId,
      requestId: RuntimeRequestId.make("request:forged"),
      answers: {},
      answeredBy: forged,
    },
    { type: "run.interrupt", commandId, threadId, runId, stoppedBy: forged },
    { type: "thread.stop", commandId, threadId, stoppedBy: forged },
  ];
  for (const command of commands) {
    const stamped = ThreadManagementService.withCreationProvenance(command, {
      createdBy: "user",
      creationSource: "web",
    });
    expect(stamped).toMatchObject({ type: command.type, commandId, threadId });
    for (const field of [
      "senderThreadId",
      "linkedSender",
      "scheduledTaskId",
      "answeredBy",
      "stoppedBy",
    ]) {
      expect(stamped, command.type).not.toHaveProperty(field);
    }
  }
});

// Keeps the service's shared reads open until the test ends.
const buildService = <E, R>(
  layer: Layer.Layer<ThreadManagementService.ThreadManagementService, E, R>,
) =>
  Layer.build(layer).pipe(Effect.map(Context.get(ThreadManagementService.ThreadManagementService)));

const delegatedWaitState: Orchestrator.OrchestratorV2["Service"]["delegatedWaitState"] = (
  _threadId,
  { subagents },
) => Effect.succeed({ limitedRunIds: new Set(), subagents });

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect("lists subagents but neither side chats nor workflow steps", () =>
  Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const listed = yield* service.listProjectThreads({ includeSubagents: true });
    expect(listed.map((thread) => thread.id)).toEqual(["ordinary", "subagent"]);
  }).pipe(
    Effect.provide(
      ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            listActiveThreads: () =>
              Effect.succeed(
                Object.entries({
                  ordinary: {},
                  subagent: { relationshipToParent: "subagent" },
                  "side-chat": { sideChat: true },
                  "workflow-step": { workflowStep: true },
                }).map(([id, lineage], index) => ({
                  id: ThreadId.make(id),
                  lineage,
                  updatedAt: DateTime.makeUnsafe(10 - index),
                })) as never,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      ),
    ),
  ),
);

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "fails a fresh send while a turn runs", running: true, extra: { freshContext: true } },
  {
    label: "fails an output-schema send while a turn runs",
    running: true,
    extra: { outputSchema: { type: "object" } },
  },
])("sendToThread with a missing worktree that cannot be recreated $label", ({ running, extra }) => {
  const projectId = ProjectId.make("project:thread-management:worktree-gone");
  const threadId = ThreadId.make("thread:thread-management:worktree-gone");
  const dispatched: Array<string> = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.succeed(ThreadWorktreeRestore, {
        markSetupPending: () => Effect.void,
        pendingSetup: () => Effect.undefined,
        setupDone: () => Effect.void,
        runSetupOnce: (_worktreePath, setup) => setup,
        restoreLeased: () => Effect.void,
        refusal: () => Effect.undefined,
        restore: () =>
          Effect.fail(
            new WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provide(
      Layer.mock(CommandOutputHub.CommandOutputHub)({ withLiveOutput: Effect.succeed }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [
                  {
                    id: RunId.make("run:thread-management:worktree-gone"),
                    status: "running",
                    activeAttemptId: "attempt:thread-management:worktree-gone",
                  },
                ]
              : [],
            providerTurns: running
              ? [
                  {
                    runAttemptId: "attempt:thread-management:worktree-gone",
                    status: "running",
                  },
                ]
              : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:thread-management:worktree-gone"),
        messageId: MessageId.make("message:thread-management:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        ...extra,
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    const steers = running && extra === undefined;
    // The mock records no message, so a dispatched send ends in the projection read.
    expect(error._tag).toBe(
      steers ? "ThreadManagementDurableRunProjectionError" : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(steers ? ["message.dispatch"] : []);
  }).pipe(Effect.provide(layerTest));
});

it.effect("getTurnItem returns no item once a tool's output was deleted from history", () => {
  const stored = {
    id: TurnItemId.make("item:tool"),
    type: "dynamic_tool",
    threadId: ThreadId.make("thread:expired"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    toolName: "chart",
    input: {},
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  } satisfies OrchestrationV2TurnItem;
  const read = (item: OrchestrationV2TurnItem) =>
    Effect.flatMap(ThreadManagementService.ThreadManagementService, (service) =>
      service.getTurnItem({ threadId: item.threadId, itemId: item.id }),
    ).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({ getTurnItem: () => Effect.succeed(item) }),
          ),
          Layer.provide(Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({})),
          Layer.provide(ServerSettings.layerTest()),
        ),
      ),
    );
  return Effect.gen(function* () {
    expect(yield* read({ ...stored, output: "done" })).toMatchObject({ item: { output: "done" } });
    expect(yield* read({ ...stored, outputExpired: true })).toEqual({ item: null });
  });
});

it.effect("a thread attachment does not carry the deleted-output mark", () => {
  const threadId = ThreadId.make("thread:expired-transcript");
  const row = (item: Record<string, unknown>) => ({ visibility: "local", item });
  const kept = row({ id: "kept", type: "dynamic_tool", toolName: "chart", output: "done" });
  const expired = { id: "expired", type: "dynamic_tool", toolName: "chart", input: {} };
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getTranscriptByteFloor: () => Effect.succeed(0),
        getThreadSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            projection: {
              thread: { id: threadId, title: "Expired" },
              updatedAt: DateTime.makeUnsafe(0),
              visibleTurnItems: [kept, row({ ...expired, outputExpired: true })],
            } as unknown as OrchestrationV2ThreadProjection,
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );
  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const { items } = yield* service.getThreadTranscript(threadId);
    expect(items).toStrictEqual([kept, row(expired)]);
  }).pipe(
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
    }),
    Effect.provide(layerTest),
  );
});

it.effect("item, timeline and transcript reads carry only a running command's live output", () => {
  const threadId = ThreadId.make("thread:live-output");
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const command = (id: string, status: "running" | "completed") =>
    ({
      id: TurnItemId.make(id),
      type: "command_execution",
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status,
      title: null,
      input: "serve",
      output: "starting\n",
      startedAt: now,
      completedAt: status === "running" ? null : now,
      updatedAt: now,
    }) satisfies OrchestrationV2TurnItem;
  const items = [command("item:running", "running"), command("item:saved", "completed")];
  const rows = items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));
  const layerHub = CommandOutputHub.layer.pipe(
    Layer.provide(Layer.mock(EventSink.EventSinkV2)({})),
    Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
  );
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(Layer.mock(ThreadWorktreeRestore)({})),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provideMerge(layerHub),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getTurnItem: ({ itemId }) =>
          Effect.succeed(items.find((item) => item.id === itemId) ?? null),
        getTimelinePage: () => Effect.succeed({ items: rows } as never),
        getTranscriptByteFloor: () => Effect.succeed(0),
        getThreadSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            projection: {
              thread: { id: threadId, title: "Live output" },
              updatedAt: now,
              visibleTurnItems: rows,
            } as unknown as OrchestrationV2ThreadProjection,
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );
  return Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    for (const { id } of items) {
      yield* hub.append({ threadId, itemId: id, chunk: "starting\nready\n" });
    }
    const outputs = (read: ReadonlyArray<OrchestrationV2TurnItem | null>) =>
      read.map((item) => (item?.type === "command_execution" ? item.output : undefined));
    const expected = ["starting\nready\n", "starting\n"];

    const details = yield* Effect.forEach(items, ({ id }) =>
      threads.getTurnItem({ threadId, itemId: id }),
    );
    expect(outputs(details.map(({ item }) => item))).toEqual(expected);
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputs(page.items.map(({ item }) => item))).toEqual(expected);
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputs(transcript.items.map(({ item }) => item))).toEqual(expected);
  }).pipe(
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
    Effect.provide(layerTest),
  );
});

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const lastRunId = RunId.make("run:thread-management:wait-restart:3");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const now = yield* DateTime.now;
    yield* store.apply({
      type: "thread.created",
      id: EventId.make("event:wait-restart:thread"),
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId,
        title: "Restart wait",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const putRun = (
      run: Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "restartContinuationOfRunId">,
      type: "run.created" | "run.updated" = "run.created",
    ) =>
      store.apply({
        type,
        id: EventId.make(`event:wait-restart:${run.id}:${run.status}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${run.id}`),
          rootNodeId: NodeId.make(`node:${run.id}`),
          activeAttemptId: null,
          requestedAt: now,
          startedAt: now,
          completedAt: run.status === "running" ? null : now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    yield* putRun({ id: runId, ordinal: 1, status: "cancelled" });
    const historySize = 10;
    yield* sql`
      WITH RECURSIVE history(ordinal) AS (
        SELECT 2 UNION ALL SELECT ordinal + 1 FROM history WHERE ordinal < ${historySize}
      )
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
        status, requested_at, completed_at, payload_json
      )
      SELECT 'run:wait-history:' || history.ordinal, thread_id, history.ordinal, provider,
        provider_instance_id, provider_thread_id, 'completed', requested_at, completed_at,
        json_set(payload_json, '$.id', 'run:wait-history:' || history.ordinal,
          '$.ordinal', history.ordinal, '$.status', 'completed')
      FROM history CROSS JOIN orchestration_v2_projection_runs WHERE run_id = ${runId}
    `;
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const reads = yield* Queue.unbounded<number>();
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (id, fields, filter) =>
            store.getThreadRecords(id, fields, filter).pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
              ),
              Effect.tap((records) =>
                "runs" in records && Array.isArray(records.runs)
                  ? Queue.offer(reads, records.runs.length)
                  : Effect.void,
              ),
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const { queries, trace } = traceSqlRouting();
    const fiber = yield* trace(
      service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const initialRows = yield* Queue.take(reads);
    const continuation = {
      id: continuationId,
      ordinal: historySize + 1,
      restartContinuationOfRunId: runId,
      status: "running",
    } as const;
    yield* putRun(continuation);
    yield* putRun({
      ...continuation,
      id: RunId.make("run:wait-restart:later-branch"),
      ordinal: historySize + 2,
      status: "failed",
    });
    pending = false;
    yield* Queue.offer(events, stored(1, { type: "run.updated", payload: continuation }));
    const continuationRows = yield* Queue.take(reads);
    yield* putRun({ ...continuation, status: "cancelled" }, "run.updated");
    const lastRun = {
      id: lastRunId,
      ordinal: historySize + 3,
      restartContinuationOfRunId: continuationId,
      status: "completed",
    } as const;
    yield* putRun(lastRun);
    yield* Queue.offer(events, stored(2, { type: "run.updated", payload: lastRun }));
    const result = yield* Fiber.join(fiber);
    const lastRows = yield* Queue.take(reads);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: lastRunId, status: "completed" },
    });
    expect([initialRows, continuationRows, lastRows]).toEqual([1, 2, 3]);
    const statement = queries.find(({ query }) =>
      query.includes("orchestration_v2_projection_runs"),
    );
    expect(statement).toBeDefined();
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement!.query}`, [
      threadId,
      threadId,
      JSON.stringify([runId]),
      threadId,
    ]);
    const planDetails = plan.map(({ detail }) => detail).join("\n");
    expect(planDetails).toMatch(
      /SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
    );
    expect(planDetails).toMatch(
      /SEARCH continuation USING INDEX orchestration_v2_projection_runs_restart_continuation_idx \(thread_id=\? AND <expr>=\?\)/,
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("waitForThread can wait past an ended run for the thread's delegated work", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-delegated");
    const threadId = ThreadId.make("thread:thread-management:wait-delegated");
    const runId = RunId.make("run:thread-management:wait-delegated");
    const wakeRunId = RunId.make("run:thread-management:wait-delegated:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "running" ? null : at(end),
      }) as unknown as OrchestrationV2Run;
    // The run ended, but a task it delegated still runs and will wake the thread.
    let runs = [run(runId, 1, "completed", 1)];
    let subagents = [{ status: "running" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: [],
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    // Without the option, the ended run is the answer, as before.
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).toMatchObject({ timedOut: false, run: { id: runId } });
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).not.toHaveProperty("resultRun");

    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // A wait that returns early fails below instead of hanging here.
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    // The task finishes; its delivery wakes the thread, whose next run answers.
    subagents = [{ status: "completed" }];
    runs = [...runs, run(wakeRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed" },
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect(
  "waits for one thread's delegated work share a read, never one begun before they asked",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:shared-wait");
      const threadId = ThreadId.make("thread:thread-management:shared-wait");
      const runId = RunId.make("run:thread-management:shared-wait");
      const ended = DateTime.makeUnsafe(1_000);
      const run = {
        id: runId,
        ordinal: 1,
        status: "completed",
        startedAt: ended,
        completedAt: ended,
      };
      const sawRunning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let subagents = [{ status: "running" }];
      let workReads = 0;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: (_threadId, fields) =>
              Effect.gen(function* () {
                const records = {
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: [run],
                  messages: [],
                  subagents,
                  providerThreads: [],
                } as unknown as OrchestrationV2ThreadProjection;
                if (!fields.some((field) => field === "subagents")) return records;
                workReads += 1;
                if (workReads === 1) {
                  yield* Deferred.succeed(sawRunning, undefined);
                  yield* Deferred.await(release);
                }
                return records;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        const wait = service.waitForThread({
          projectId,
          threadId,
          runId,
          timeoutMs: 60_000,
          untilDelegatedWorkSettled: true,
        });
        const early = yield* wait.pipe(Effect.forkChild);
        yield* Deferred.await(sawRunning);
        subagents = [{ status: "completed" }];
        // No later event would wake this wait, so it must not decide from the held read.
        const late = yield* wait.pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(late)).toMatchObject({
          timedOut: false,
          resultRun: { id: runId },
        });
        yield* Fiber.interrupt(early);

        workReads = 1;
        yield* Effect.all([wait, wait], { concurrency: "unbounded" }).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
        );
        expect(workReads).toBe(2);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each(["first", "final"] as const)(
  "a wait's %s check times out behind another wait's stalled read without disturbing it",
  (check) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:stalled-read");
      const threadId = ThreadId.make("thread:thread-management:stalled-read");
      const runId = RunId.make("run:thread-management:stalled-read");
      const ended = DateTime.makeUnsafe(1_000);
      const run = {
        id: runId,
        ordinal: 1,
        status: "completed",
        startedAt: ended,
        completedAt: ended,
      };
      const firstRead = yield* Deferred.make<void>();
      const stalled = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const stalledRead = check === "first" ? 1 : 2;
      let subagents = [{ status: "running" }];
      let workReads = 0;
      let interruptedReads = 0;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: (_threadId, fields) =>
              Effect.gen(function* () {
                if (fields.some((field) => field === "subagents")) {
                  workReads += 1;
                  yield* Deferred.succeed(firstRead, undefined);
                  if (workReads === stalledRead) {
                    yield* Deferred.succeed(stalled, undefined);
                    yield* Deferred.await(release).pipe(
                      Effect.onInterrupt(() => Effect.sync(() => void (interruptedReads += 1))),
                    );
                  }
                }
                return {
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: [run],
                  messages: [],
                  subagents,
                  providerThreads: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const wait = (timeoutMs: number) =>
        service
          .waitForThread({ projectId, threadId, runId, timeoutMs, untilDelegatedWorkSettled: true })
          .pipe(Effect.forkChild);

      let limited: Effect.Success<ReturnType<typeof wait>> | undefined;
      if (check === "final") {
        limited = yield* wait(1_000);
        yield* Deferred.await(firstRead);
        // Lets the first check end before the other wait takes the shared read.
        yield* TestClock.adjust("10 millis");
      }
      const stalledWait = yield* wait(60_000);
      yield* Deferred.await(stalled);
      limited ??= yield* wait(10);
      const queued = yield* wait(60_000);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(limited)).toEqual({ threadId, run, timedOut: true });
      expect([workReads, interruptedReads]).toEqual([stalledRead, 0]);

      subagents = [{ status: "completed" }];
      yield* Deferred.succeed(release, undefined);
      for (const other of [stalledWait, queued]) {
        expect(yield* Fiber.join(other)).toMatchObject({
          timedOut: false,
          resultRun: { id: runId },
        });
      }
      expect(interruptedReads).toBe(0);
      // A free read still decides, however little time is left.
      expect(yield* Fiber.join(yield* wait(0))).toMatchObject({ timedOut: false });
    }),
);

it.effect("a run's delegated work does not include a message queued behind it", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-queued");
    const threadId = ThreadId.make("thread:thread-management:wait-queued");
    const runId = RunId.make("run:thread-management:wait-queued");
    const queuedRunId = RunId.make("run:thread-management:wait-queued:queued");
    const wakeRunId = RunId.make("run:thread-management:wait-queued:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: status === "queued" ? null : at(end - 1),
        completedAt: status === "completed" ? at(end) : null,
      }) as unknown as OrchestrationV2Run;
    // The run ended; another message was sent to the thread and waits behind it.
    let runs = [run(runId, 1, "completed", 1), run(queuedRunId, 2, "queued", 0)];
    let messages: Array<object> = [
      { id: `message:${queuedRunId}`, runId: queuedRunId, role: "user", createdBy: "agent" },
    ];
    let subagents: Array<object> = [];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  // Only a read of the runs' own messages sees the send; the other reads monitor notices.
                  messages: filter?.messageRunIds === undefined ? [] : messages,
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 60 * 60 * 1_000,
      untilDelegatedWorkSettled: true,
    };
    expect(yield* service.waitForThread(wait)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId, status: "completed" },
    });

    // A task the run delegated still holds it, and its wake answers, ahead of the queued send.
    subagents = [{ runId, status: "running" }];
    const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    subagents = [{ runId, status: "completed" }];
    runs = [...runs, run(wakeRunId, 3, "completed", 3)];
    messages = [
      ...messages,
      { id: `message:${wakeRunId}`, runId: wakeRunId, role: "user", delegatedCompletion: {} },
    ];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect.each(["run.created", "thread.settled"] as const)(
  "waitForThread answers with the limited run once %s leaves only a blocked wake behind it",
  (eventType) =>
    Effect.gen(function* () {
      const key = `thread-management:wait-limited:${eventType}`;
      const projectId = ProjectId.make(`project:${key}`);
      const threadId = ThreadId.make(`thread:${key}`);
      const runId = RunId.make(`run:${key}`);
      const wakeRunId = RunId.make(`run:${key}:wake`);
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const startedAt = DateTime.makeUnsafe(0);
      const limited = {
        id: runId,
        ordinal: 1,
        status: "failed",
        startedAt,
        completedAt: startedAt,
      };
      const wake = { id: wakeRunId, ordinal: 2, status: "queued", startedAt: null };
      let runs: Array<object> = eventType === "run.created" ? [limited] : [limited, wake];
      let blocked = false;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedWaitState: () =>
              Effect.sync(() => ({
                limitedRunIds: new Set(blocked ? [wakeRunId] : []),
                // The result is claimed by the blocked wake.
                subagents: blocked ? [] : ([{ runId, status: "running" }] as never),
              })),
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === eventType
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    messages: [],
                    subagents: [],
                    providerThreads: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const fiber = yield* service
        .waitForThread({
          projectId,
          threadId,
          timeoutMs: 60 * 60 * 1_000,
          untilDelegatedWorkSettled: true,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      runs = [limited, wake];
      blocked = true;
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: eventType, threadId, payload: {} },
      } as unknown as OrchestrationV2StoredEvent);
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, status: "failed" },
      });
    }),
);

it.effect("a run's delegated work excludes an earlier run's tasks, not a later run's restart", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-earlier");
    const threadId = ThreadId.make("thread:thread-management:wait-earlier");
    const earlierRunId = RunId.make("run:thread-management:wait-earlier:earlier");
    const runId = RunId.make("run:thread-management:wait-earlier");
    const monitorRunId = RunId.make("run:thread-management:wait-earlier:monitor");
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number) =>
      ({
        id,
        ordinal,
        status: "completed",
        startedAt: at(ordinal - 1),
        completedAt: at(ordinal),
      }) as unknown as OrchestrationV2Run;
    const monitorNotice = {
      id: `message:${monitorRunId}`,
      runId: monitorRunId,
      role: "user",
      notification: { source: { kind: "monitor" }, outcome: "updated" },
    };
    // The earlier run's task is still running; a monitor update after the run lost its process.
    let monitorContinuationPending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: (pendingRun) =>
            Effect.sync(() => pendingRun.id === monitorRunId && monitorContinuationPending),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [run(earlierRunId, 1), run(runId, 2), run(monitorRunId, 3)],
              messages:
                filter?.messageRunIds?.includes(monitorRunId) === false ? [] : [monitorNotice],
              subagents: [{ runId: earlierRunId, status: "running" }],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 1_000,
      untilDelegatedWorkSettled: true,
    };

    const held = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(held)).timedOut).toBe(true);

    monitorContinuationPending = false;
    const settled = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(settled)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId },
    });
  }),
);

it.effect("a run's delegated work follows its task results into later runs, not a send's", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-attributed");
    const threadId = ThreadId.make("thread:thread-management:wait-attributed");
    const runId = RunId.make("run:thread-management:wait-attributed");
    const sendRunId = RunId.make("run:thread-management:wait-attributed:send");
    const sendWakeRunId = RunId.make("run:thread-management:wait-attributed:send-wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "completed" ? at(end) : null,
      }) as unknown as OrchestrationV2Run;
    const send = (id: RunId) => ({
      id: `message:${id}`,
      runId: id,
      role: "user",
      createdBy: "agent",
    });
    const wake = (id: RunId, parentRunId: RunId) => ({
      id: `message:${id}`,
      runId: id,
      role: "user",
      delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
    });
    // A send started after the run delegated a task of its own, whose result was later
    // steered into the send's run.
    let runs = [run(runId, 1, "completed", 1), run(sendRunId, 2, "running", 2)];
    let messages: Array<object> = [send(sendRunId), wake(sendRunId, runId)];
    let subagents: Array<object> = [{ runId, status: "completed" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: filter?.messageRunIds === undefined ? [] : messages,
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 60 * 60 * 1_000,
      untilDelegatedWorkSettled: true,
    };
    // The send's run received the run's result, so it answers for the run.
    const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    runs = [run(runId, 1, "completed", 1), run(sendRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      resultRun: { id: sendRunId, status: "completed" },
    });

    // A task the send delegated, and the wake its result starts, are the send's work.
    runs = [
      run(runId, 1, "completed", 1),
      run(sendRunId, 2, "completed", 2),
      run(sendWakeRunId, 3, "running", 3),
    ];
    messages = [send(sendRunId), wake(sendWakeRunId, sendRunId)];
    subagents = [{ runId: sendRunId, status: "completed" }];
    expect(yield* service.waitForThread(wait)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId, status: "completed" },
    });
  }),
);

it.effect(
  "a turn that ended without its result is waited past, and a later turn answers for it",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:owed");
      const threadId = ThreadId.make("thread:thread-management:owed");
      const runId = RunId.make("run:thread-management:owed");
      const wakeRunId = RunId.make("run:thread-management:owed:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const outputSchema = { type: "object", required: ["head"] };
      const run = (id: RunId, ordinal: number, fields: object) =>
        ({ id, ordinal, ...fields }) as unknown as OrchestrationV2Run;
      // The agent ended its turn to wait for something, without the result it was asked for.
      let runs = [run(runId, 1, { status: "completed", outputSchema })];
      const submitted: Array<unknown> = [];
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
      // Without the option the ended turn is the answer, as before.
      expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });
      // A turn asked for nothing owes nothing, so the option does not hold it.
      const plainRunId = RunId.make("run:thread-management:owed:plain");
      runs = [run(plainRunId, 0, { status: "completed" }), ...runs];
      expect(
        yield* Effect.raceFirst(
          service.waitForThread({ ...wait, runId: plainRunId, untilOutput: true }),
          Effect.as(Deferred.await(subscribed), "waited for a result"),
        ),
      ).toMatchObject({ timedOut: false, run: { id: plainRunId } });
      runs = runs.slice(1);

      const fiber = yield* service
        .waitForThread({ ...wait, untilOutput: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // Something wakes the thread. The turn it starts was asked for nothing, and submits anyway.
      // A request queued behind it asks for a result of its own, and is not the one owed.
      const queuedRunId = RunId.make("run:thread-management:owed:queued");
      runs = [
        ...runs,
        run(wakeRunId, 2, { status: "running" }),
        run(queuedRunId, 3, { status: "queued", outputSchema }),
      ];
      const accepted = yield* service.submitRunOutput({
        threadId,
        commandId: CommandId.make("command:thread-management:owed"),
        json: '{"head":"abc"}',
      });
      expect(accepted.runId).toBe(runId);
      expect(submitted).toMatchObject([
        { type: "run.output.submit", runId, value: { head: "abc" } },
      ]);
      const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
      runs = [run(runId, 1, { status: "completed", outputSchema, output }), runs[1]!, runs[2]!];
      yield* Queue.offer(events, stored(1, { type: "run.output-submitted", payload: {} }));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, output },
      });

      // The result is given once: a later plain turn has nothing to submit to.
      const again = yield* service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:thread-management:owed:again"),
          json: '{"head":"def"}',
        })
        .pipe(Effect.flip);
      expect(again.message).toContain("not asked for a result");
    }),
);

it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
    const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
    const runId = RunId.make("run:thread-management:wait-rolled-back");
    const rolledBack = {
      id: runId,
      ordinal: 1,
      status: "rolled_back",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1_000),
    } as unknown as OrchestrationV2Run;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [rolledBack],
              messages: [],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // Nothing will ever run there again, so a wait still open runs out here.
    yield* TestClock.adjust(Duration.millis(60_000));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "rolled_back" },
      resultRun: { id: runId, status: "rolled_back" },
    });
  }),
);

it.effect("waitForThread waits for output only from a run that was asked for one", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-output");
    const threadId = ThreadId.make("thread:thread-management:wait-output");
    const askedRunId = RunId.make("run:thread-management:wait-output:asked");
    const plainRunId = RunId.make("run:thread-management:wait-output:plain");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [
                { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                { id: plainRunId, status: "completed" },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const wait = (runId: RunId) =>
      service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
        .pipe(Effect.forkChild);
    const asked = yield* wait(askedRunId);
    const plain = yield* wait(plainRunId);
    yield* TestClock.adjust(Duration.millis(60_000));

    // A later turn may still submit the result the first run owes.
    expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
    // Nothing can submit one for a run that never asked, so its end is the answer.
    expect(yield* Fiber.join(plain)).toMatchObject({
      timedOut: false,
      run: { id: plainRunId, status: "completed" },
    });
  }),
);

it.effect("waitForThread returns the cut run once its continuation is declined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-declined");
    const threadId = ThreadId.make("thread:thread-management:wait-declined");
    const runId = RunId.make("run:thread-management:wait-declined");
    const subscribed = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: () => Effect.succeed(pending),
          awaitRestartContinuation: () => Deferred.await(declined),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
              messages: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
  }),
);

it.effect.each(["run", "delegated work", "delegated work beside a send"] as const)(
  "waitForThread answers with a continuation that starts while it checks the cut run (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-race");
      const threadId = ThreadId.make("thread:thread-management:wait-race");
      const runId = RunId.make("run:thread-management:wait-race");
      const sendRunId = RunId.make(`${runId}:send`);
      const cutRunId = RunId.make(`${runId}:cut`);
      const continuedRunId = RunId.make(`${runId}:continued`);
      const run = (id: RunId, ordinal: number, status: string, continues?: RunId) =>
        ({
          id,
          ordinal,
          status,
          startedAt: DateTime.makeUnsafe(ordinal * 1_000),
          completedAt: DateTime.makeUnsafe(ordinal * 1_000 + 500),
          ...(continues === undefined ? {} : { restartContinuationOfRunId: continues }),
        }) as unknown as OrchestrationV2Run;
      const delegated = scenario !== "run";
      const beside = scenario === "delegated work beside a send";
      // A wake cut by the restart is the delegated work's last run; alone, the waited run is cut.
      const cut = delegated ? cutRunId : runId;
      let runs = [
        run(runId, 1, delegated ? "completed" : "cancelled"),
        ...(beside ? [run(sendRunId, 2, "completed")] : []),
        ...(delegated ? [run(cutRunId, 3, "cancelled")] : []),
      ];
      const messages = [
        { id: `message:${sendRunId}`, runId: sendRunId, role: "user", createdBy: "agent" },
        {
          id: `message:${cutRunId}`,
          runId: cutRunId,
          role: "user",
          delegatedCompletion: { parentRunId: runId },
        },
      ];
      // The continuation starts right as its effect stops being pending.
      const settleContinuation = Effect.sync(() => {
        if (!runs.some((candidate) => candidate.id === continuedRunId))
          runs = [...runs, run(continuedRunId, 4, "completed", cut)];
        return false;
      });
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: (candidate) =>
              candidate.id === cut ? settleContinuation : Effect.succeed(false),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedTaskResultPending: () => settleContinuation,
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: (_threadId, _fields, filter) =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    messages: filter?.messageRunIds === undefined ? [] : messages,
                    subagents: [],
                    providerThreads: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const result = yield* service.waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: delegated,
      });

      expect(result).toMatchObject({
        timedOut: false,
        [delegated ? "resultRun" : "run"]: { id: continuedRunId, status: "completed" },
      });
    }),
);

const makeLayerPromotedWait = (
  adapters: Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0],
) => {
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "promoted-wait" },
    ProviderAdapterRegistry.layerFromAdapters(adapters),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  return ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );
};
const layerCodexThread = Layer.suspend(() =>
  makeLayerPromotedWait([
    {
      instanceId: TEST_PROVIDER_INSTANCE_ID,
      driver: TEST_PROVIDER_DRIVER,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("this test does not execute provider turns"),
    },
  ]),
);
const layerPromotedWait = Layer.suspend(() => makeLayerPromotedWait([]));

const layerRestartWait = Layer.suspend(() => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "restart-wait" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerRecovery = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(EventStore.layer, ProjectionStore.layer, IdAllocator.layer).pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(layerDb),
      ),
    ),
  );
  return Layer.mergeAll(ThreadManagementService.layer, layerRecovery).pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );
});

/** A queued message that Send now moved into the running turn, and named waits on it. */
const promotedMessage = Effect.fnUntraced(function* (
  steerStatus: OrchestrationV2TurnItem["status"] = "pending",
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:promoted");
  const projectId = ProjectId.make("project:promoted");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
  const active: OrchestrationV2Run = {
    id: RunId.make("active"),
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message:active"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    queuePosition: null,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const original: OrchestrationV2Run = {
    ...active,
    id: RunId.make("original"),
    ordinal: 2,
    userMessageId: MessageId.make("message:original"),
    status: "cancelled",
    startedAt: null,
    completedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: original.userMessageId,
    threadId,
    runId: active.id,
    nodeId: null,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Follow up",
    streaming: false,
    attachments: [],
    createdAt: now,
    updatedAt: now,
  };
  const steer = {
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    type: "user_message",
    threadId,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: steerStatus,
    title: null,
    createdBy: "user",
    creationSource: "web",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: [],
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  const runEvent = (key: string, type: "run.created" | "run.updated", run: OrchestrationV2Run) => ({
    id: EventId.make(key),
    type,
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: run,
  });
  const messageEvent = (key: string, payload: typeof message) => ({
    id: EventId.make(key),
    type: "message.updated" as const,
    threadId,
    occurredAt: now,
    payload,
  });
  const itemEvent = (key: string, payload: OrchestrationV2TurnItem) => ({
    id: EventId.make(key),
    type: "turn-item.updated" as const,
    threadId,
    occurredAt: now,
    payload,
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Promoted",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      runEvent("active", "run.created", active),
      runEvent("original", "run.created", original),
      messageEvent("promoted", message),
      itemEvent("steer", steer),
    ],
  });
  const wait = Effect.fnUntraced(function* (
    options: Pick<
      Parameters<typeof threads.waitForThread>[0],
      "questionCursor" | "untilDelegatedWorkSettled"
    > & { readonly runId?: RunId } = {},
  ) {
    const waiter = yield* threads
      .waitForThread({
        threadId,
        projectId,
        runId: original.id,
        timeoutMs: 15_000,
        ...options,
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    return waiter;
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hasUnreadSteer = orchestrator.hasUnreadSteer;
  const sawUnread = yield* Deferred.make<void>();
  vi.spyOn(orchestrator, "hasUnreadSteer").mockImplementation((...args) =>
    hasUnreadSteer(...args).pipe(
      Effect.tap((unread) => (unread ? Deferred.succeed(sawUnread, undefined) : Effect.void)),
    ),
  );
  const retry: OrchestrationV2Run = {
    ...active,
    id: RunId.make("retry"),
    ordinal: 3,
    userMessageId: message.id,
    status: "queued",
    startedAt: null,
  };
  const requeue = sink.write({
    events: [
      runEvent("retry", "run.created", retry),
      messageEvent("requeued", { ...message, runId: retry.id }),
      itemEvent("steer-requeued", { ...steer, runId: retry.id, inputIntent: "queued_turn" }),
    ],
  });
  const endHost = sink.write({
    events: [
      runEvent("active-done", "run.updated", { ...active, status: "completed", completedAt: now }),
    ],
  });
  const endRetry = sink.write({
    events: [
      runEvent("retry-done", "run.updated", {
        ...retry,
        status: "completed",
        startedAt: now,
        completedAt: now,
      }),
    ],
  });
  return {
    sink,
    now,
    active,
    original,
    message,
    steer,
    wait,
    retry,
    requeue,
    endHost,
    endRetry,
    sawUnread: Deferred.await(sawUnread),
    runEvent,
    messageEvent,
    itemEvent,
  };
});

it.effect.each([{ read: true }, { read: false }])(
  "a restart sends a steer again only when its provider has no record of it (read: $read)",
  ({ read }) =>
    Effect.gen(function* () {
      const { sink, now, active, steer, runEvent, itemEvent } = yield* promotedMessage();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const driver = ProviderDriverKind.make("codex");
      const providerThreadId = ProviderThreadId.make("provider-thread:cut");
      yield* sink.write({
        events: [
          {
            id: EventId.make("cut-provider-thread"),
            type: "provider-thread.updated",
            threadId: active.threadId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              appThreadId: active.threadId,
              ownerNodeId: null,
              driver,
              providerInstanceId: active.providerInstanceId,
              providerSessionId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          itemEvent("cut-steer", {
            ...steer,
            providerThreadId,
            providerTurnId: ProviderTurnId.make("turn:cut"),
          }),
          runEvent("cut", "run.updated", {
            ...active,
            providerThreadId,
            status: "cancelled",
            completedAt: now,
          }),
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const { runs, turnItems } = yield* orchestrator.getThreadProjection(active.threadId);
      expect(runs.filter((run) => run.steerFollowUpOfRunId === active.id)).toHaveLength(
        read ? 0 : 1,
      );
      const item = turnItems.find((candidate) => candidate.id === steer.id);
      if (read) expect(item).toMatchObject({ runId: active.id, status: "completed" });
      else expect(item?.runId).not.toBe(active.id);
    }).pipe(
      Effect.provide(
        makeLayerPromotedWait([
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: () => Effect.die("unused"),
            readSteers: ({ steers }) =>
              Effect.succeed(
                read
                  ? steers.flatMap((candidate) =>
                      candidate.providerTurnId === "turn:cut" ? [candidate.messageId] : [],
                    )
                  : [],
              ),
          },
        ]),
      ),
    ),
);

it.effect.each([
  { label: "", options: {} },
  { label: " when its question cursor changed", options: { questionCursor: "answered" } },
])("waitForThread holds an ended host for its unread promoted message$label", ({ options }) =>
  Effect.gen(function* () {
    const { wait, retry, requeue, endHost, endRetry, sawUnread } = yield* promotedMessage();
    yield* endHost;
    const waiter = yield* wait(options);
    const premature = yield* Effect.raceFirst(Fiber.join(waiter), sawUnread);
    expect(premature).toBeUndefined();
    yield* requeue;
    yield* endRetry;
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: retry.id } });
  }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect("waitForThread sees a declined promoted message cancelled while its host runs", () =>
  Effect.gen(function* () {
    const { sink, now, wait, retry, requeue, runEvent } = yield* promotedMessage();
    const waiter = yield* wait();
    yield* requeue;
    yield* sink.write({
      events: [
        runEvent("retry-cancelled", "run.updated", {
          ...retry,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: retry.id, status: "cancelled" },
    });
  }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect(
  "waitForThread follows a promoted message back to the queue when steering is declined",
  () =>
    Effect.gen(function* () {
      const { wait, retry, requeue, endHost, endRetry } = yield* promotedMessage();
      const waiter = yield* wait({ untilDelegatedWorkSettled: true });
      yield* requeue;
      yield* endHost;
      yield* endRetry;
      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(retry.id);
      expect(waited.resultRun?.id).toBe(retry.id);
    }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect("waitForThread settles a queued run that starts behind a newer one", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:overtaken"), now);
    const waited = makeRun(thread.id, RunId.make("waited"), now, {
      ordinal: 2,
      status: "queued",
      startedAt: null,
      completedAt: null,
    });
    const newer = makeRun(thread.id, RunId.make("newer"), now, { ordinal: 3 });
    const created = (run: OrchestrationV2Run) => [
      runEvent(`run:${run.id}`, "run.created", run),
      messageUpdatedEvent(
        `message:${run.id}`,
        makeMessage(thread.id, run.userMessageId, now, { role: "user", runId: run.id }),
      ),
    ];
    yield* sink.write({ events: [threadCreatedEvent("thread", thread), ...created(waited)] });
    const waiter = yield* threads
      .waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: waited.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: 15_000,
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);

    yield* sink.write({
      events: [
        ...created(newer),
        runEvent("waited-done", "run.updated", {
          ...waited,
          ordinal: 4,
          status: "completed",
          startedAt: now,
          completedAt: now,
        }),
      ],
    });

    const result = yield* Fiber.join(waiter).pipe(
      Effect.timeoutOption("5 seconds"),
      TestClock.withLive,
    );
    expect(Option.getOrNull(result)).toMatchObject({
      timedOut: false,
      resultRun: { id: waited.id },
    });
  }).pipe(Effect.provide(layerCodexThread)),
);
it.effect(
  "waitForThread sees the new host end while it follows a message Send now just moved",
  () =>
    Effect.gen(function* () {
      const { sink, active, original, message, wait, endHost, runEvent, messageEvent } =
        yield* promotedMessage("completed");
      yield* sink.write({
        events: [
          runEvent("original-queued", "run.updated", {
            ...original,
            status: "queued",
            completedAt: null,
          }),
          messageEvent("message-queued", { ...message, runId: original.id }),
        ],
      });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const hostEndSeen = yield* Deferred.make<void>();
      const streamStoredEventsFrom = orchestrator.streamStoredEventsFrom;
      vi.spyOn(orchestrator, "streamStoredEventsFrom").mockImplementation((input) =>
        streamStoredEventsFrom(input).pipe(
          Stream.tap(({ event }) =>
            event.id === "active-done" ? Deferred.succeed(hostEndSeen, undefined) : Effect.void,
          ),
        ),
      );
      const getThreadRecords = orchestrator.getThreadRecords;
      let hostEnded = false;
      vi.spyOn(orchestrator, "getThreadRecords").mockImplementation((...args) =>
        getThreadRecords(...args).pipe(
          Effect.tap(() => {
            if (hostEnded || args[2]?.runIds?.includes(active.id) !== true) return Effect.void;
            hostEnded = true;
            return endHost.pipe(
              Effect.andThen(Deferred.await(hostEndSeen)),
              // Lets the wait take the event in before this read returns the run as still active.
              Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 50 })),
              Effect.orDie,
            );
          }),
        ),
      );
      const waiter = yield* wait();
      yield* sink.write({
        events: [
          runEvent("original-moved", "run.updated", original),
          messageEvent("message-moved", message),
        ],
      });
      // The clock stands still, so only the host's own event can end this wait.
      expect(yield* Fiber.join(waiter)).toMatchObject({
        timedOut: false,
        run: { id: active.id, status: "completed" },
      });
      expect(hostEnded).toBe(true);
    }).pipe(Effect.provide(layerPromotedWait)),
);

// The host's own wait does not follow the message, so only the discarded item can wake it.
it.effect.each([
  { waited: "promoted message", runId: undefined },
  { waited: "host run", runId: RunId.make("active") },
])("waitForThread settles once Stop discards an unread steer: $waited", ({ runId }) =>
  Effect.gen(function* () {
    const { sink, now, active, steer, wait, sawUnread, runEvent, itemEvent } =
      yield* promotedMessage();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const resultPending = orchestrator.delegatedTaskResultPending;
    const sawPending = yield* Deferred.make<void>();
    vi.spyOn(orchestrator, "delegatedTaskResultPending").mockImplementation((...args) =>
      resultPending(...args).pipe(
        Effect.tap((pending) => (pending ? Deferred.succeed(sawPending, undefined) : Effect.void)),
      ),
    );
    const waiter = yield* wait({
      untilDelegatedWorkSettled: true,
      ...(runId === undefined ? {} : { runId }),
    });
    yield* sink.write({
      // No reaction handles the steer, so the test decides when it is discarded.
      commandId: CommandId.make("command:runtime-reconcile:active-stopped"),
      events: [
        runEvent("active-stopped", "run.updated", {
          ...active,
          status: "interrupted",
          completedAt: now,
        }),
      ],
    });
    yield* runId === undefined ? sawUnread : Deferred.await(sawPending);
    yield* sink.write({
      events: [itemEvent("steer-discarded", { ...steer, status: "cancelled", completedAt: now })],
    });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect("waitForThread returns the result of the turn that answered a cut run's question", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:cut-question"), now);
    const cut = makeRun(thread.id, RunId.make("cut"), now, {
      status: "cancelled",
      completedAt: now,
      outputSchema: { type: "object" },
    });
    const requestId = RuntimeRequestId.make("request:color");
    const nodeId = NodeId.make("node:color");
    yield* sink.write({
      events: [
        threadCreatedEvent("thread", thread),
        runEvent("cut", "run.created", cut),
        {
          id: EventId.make("question-node"),
          type: "node.updated",
          threadId: thread.id,
          runId: cut.id,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: thread.id,
            runId: cut.id,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("question-request"),
          type: "runtime-request.updated",
          threadId: thread.id,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
        turnItemUpdatedEvent(
          "question",
          makeTurnItem(thread.id, TurnItemId.make("question"), now, {
            type: "user_input_request",
            runId: cut.id,
            nodeId,
            status: "waiting",
            completedAt: null,
            requestId,
            questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
          }),
        ),
      ],
    });
    const wait = threads.waitForThread({
      threadId: thread.id,
      projectId: thread.projectId,
      runId: cut.id,
      timeoutMs: 15_000,
    });
    const unanswered = yield* wait.pipe(Effect.forkChild);
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(unanswered)).toMatchObject({ timedOut: true, run: { id: cut.id } });

    const waiter = yield* wait.pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer"),
      threadId: thread.id,
      requestId,
      answers: { color: "Teal" },
    });
    const { runId } = yield* threads.submitRunOutput({
      threadId: thread.id,
      commandId: CommandId.make("submit"),
      json: '{"color":"Teal"}',
    });
    expect(runId).not.toBe(cut.id);
    const answer = (yield* orchestrator.getThreadProjection(thread.id)).runs.find(
      (run) => run.id === runId,
    )!;
    yield* sink.write({
      events: [
        runEvent("answer-done", "run.updated", {
          ...answer,
          status: "completed",
          startedAt: now,
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed", output: { value: { color: "Teal" } } },
    });
  }).pipe(Effect.provide(layerCodexThread)),
);

it.effect("waitForThread leaves a cut run when its answer was steered into another run", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:steered-answer"), now);
    const outputSchema = { type: "object" };
    const cut = makeRun(thread.id, RunId.make("cut"), now, {
      status: "cancelled",
      completedAt: now,
      outputSchema,
    });
    const other = makeRun(thread.id, RunId.make("other"), now, {
      ordinal: 2,
      completedAt: now,
      outputSchema,
      output: { value: { count: 3 }, submittedAt: DateTime.formatIso(now) },
    });
    const requestId = RuntimeRequestId.make("request:color");
    yield* sink.write({
      events: [
        threadCreatedEvent("thread", thread),
        runEvent("cut", "run.created", cut),
        runEvent("other", "run.created", other),
        turnItemUpdatedEvent(
          "question",
          makeTurnItem(thread.id, TurnItemId.make("question"), now, {
            type: "user_input_request",
            runId: cut.id,
            requestId,
            questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
          }),
        ),
        messageUpdatedEvent(
          "answer",
          makeMessage(thread.id, MessageId.make(`async-answer:${requestId}`), now, {
            role: "user",
            runId: other.id,
          }),
        ),
      ],
    });
    const waited = yield* threads.waitForThread({
      threadId: thread.id,
      projectId: thread.projectId,
      runId: cut.id,
      timeoutMs: 15_000,
    });
    expect(waited).toMatchObject({ timedOut: false, run: { id: cut.id, status: "cancelled" } });
  }).pipe(Effect.provide(layerCodexThread)),
);

/** A completed run whose awaited command is still running, and a later run without work. */
const seedAwaitedCommand = Effect.fnUntraced(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { sink, now, active, message, runEvent, messageEvent, endHost } =
    yield* promotedMessage("completed");
  const { threadId, providerInstanceId } = active;
  const driver = ProviderDriverKind.make("codex");
  const providerThreadId = ProviderThreadId.make("provider-thread:restart-wait");
  const providerSessionId = ProviderSessionId.make("session:restart-wait");
  const awaiting = {
    ...active,
    status: "completed" as const,
    completedAt: now,
    providerThreadId,
  };
  const later: OrchestrationV2Run = {
    ...awaiting,
    id: RunId.make("later"),
    ordinal: 3,
    userMessageId: MessageId.make("message:later"),
  };
  const roster = (
    pendingBackgroundTasks: NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>,
  ) => ({
    id: EventId.make(`roster:${pendingBackgroundTasks.length}`),
    type: "provider-thread.updated" as const,
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      appThreadId: threadId,
      ownerNodeId: null,
      driver,
      providerInstanceId,
      providerSessionId,
      nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" as const },
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 3,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* endHost;
  yield* sink.write({
    events: [
      {
        id: EventId.make("session"),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: active.modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
      runEvent("awaiting-ended", "run.updated", awaiting),
      runEvent("later", "run.created", later),
      messageEvent("later-message", { ...message, id: later.userMessageId, runId: later.id }),
      roster([{ taskId: "build", kind: "command", awaited: true, runId: awaiting.id }]),
    ],
  });
  const wait = threads.waitForThread({
    threadId,
    projectId: ProjectId.make("project:promoted"),
    runId: awaiting.id,
    untilDelegatedWorkSettled: true,
    timeoutMs: 15_000,
  });
  return { threads, sink, now, awaiting, later, message, wait, roster, runEvent, messageEvent };
});

it.effect(
  "waitForThread holds a run whose awaited command a restart cut after a later message",
  () =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const { threads, sink, now, awaiting, later, message, wait, runEvent, messageEvent } =
        yield* seedAwaitedCommand();
      const waiter = yield* wait.pipe(Effect.forkChild);
      yield* TestClock.adjust(0);

      yield* recovery.reconcile("startup");
      yield* TestClock.adjust(15_000);

      // The restart continuation, still to run, restarts the command and gives the final reply.
      const waited = yield* Fiber.join(waiter);
      expect(waited.resultRun?.id).toBeUndefined();
      expect(waited.timedOut).toBe(true);

      const continuation: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("continuation"),
        ordinal: 4,
        userMessageId: MessageId.make("message:continuation"),
        restartContinuationOfRunId: later.id,
      };
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: awaiting.threadId,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });
      expect((yield* wait).resultRun?.id).toBe(continuation.id);

      // Claude reports each stopped shell after resuming. Those wakes have no report of their own.
      const wakes = ["wake-1", "wake-2"].map((id, index) => ({
        ...awaiting,
        id: RunId.make(id),
        ordinal: 5 + index,
        userMessageId: MessageId.make(`message:${id}`),
      }));
      const reply = (run: OrchestrationV2Run, text: string) => ({
        id: EventId.make(`reply:${run.id}`),
        type: "turn-item.updated" as const,
        threadId: awaiting.threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`reply:${run.id}`),
          type: "assistant_message" as const,
          threadId: awaiting.threadId,
          runId: run.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: run.ordinal * 10,
          status: "completed" as const,
          title: null,
          messageId: MessageId.make(`answer:${run.id}`),
          text,
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* sink.write({
        events: [
          reply(continuation, "FINAL"),
          ...wakes.flatMap((wake) => [
            runEvent(`run:${wake.id}`, "run.created", wake),
            messageEvent(`message:${wake.id}`, {
              ...message,
              id: wake.userMessageId,
              runId: wake.id,
              notification: {
                source: { kind: "background_task" },
                outcome: "updated",
                summary: "Background activity updated",
              },
            }),
          ]),
        ],
      });
      const named = yield* wait;
      yield* sink.write({ events: wakes.map((wake) => reply(wake, "  ")) });
      const waitUnscoped = threads.waitForThread({
        threadId: awaiting.threadId,
        projectId: ProjectId.make("project:promoted"),
        untilDelegatedWorkSettled: true,
        timeoutMs: 1000,
      });
      const unscoped = yield* waitUnscoped;
      const waitFor = (runId: RunId) =>
        threads.waitForThread({
          threadId: awaiting.threadId,
          projectId: ProjectId.make("project:promoted"),
          runId,
          untilDelegatedWorkSettled: true,
          timeoutMs: 1000,
        });
      const silentWakes = yield* Effect.forEach(wakes, (wake) => waitFor(wake.id));
      expect([named, unscoped, ...silentWakes].map((waited) => waited.resultRun?.id)).toEqual(
        Array.from({ length: 4 }, () => continuation.id),
      );

      // A question steered into the last wake went unanswered; FINAL is not its answer.
      yield* sink.write({
        events: [
          messageEvent("wake-steer", {
            ...message,
            id: MessageId.make("wake-steer"),
            runId: RunId.make("wake-2"),
          }),
        ],
      });
      expect((yield* waitUnscoped).resultRun?.id).toBe("wake-2");

      // A wake that names its source reports for that work, not for an unrelated send before it.
      const other: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("other"),
        ordinal: 7,
        userMessageId: MessageId.make("message:other"),
      };
      const sourced: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("wake-sourced"),
        ordinal: 8,
        userMessageId: MessageId.make("message:wake-sourced"),
      };
      yield* sink.write({
        events: [
          runEvent("other", "run.created", other),
          messageEvent("message:other", { ...message, id: other.userMessageId, runId: other.id }),
          reply(other, "OTHER"),
          runEvent("wake-sourced", "run.created", sourced),
          messageEvent("message:wake-sourced", {
            ...message,
            id: sourced.userMessageId,
            runId: sourced.id,
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
              sourceRunId: continuation.id,
            },
          }),
        ],
      });
      expect((yield* waitFor(sourced.id)).resultRun?.id).toBe(continuation.id);
    }).pipe(Effect.provide(layerRestartWait)),
);

it.effect(
  "waitForThread untilOutput returns the result a restart's rerun submitted after a later message",
  () =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const { threads, sink, now, awaiting, later, runEvent } = yield* seedAwaitedCommand();
      const outputSchema = { required: ["built"] };
      yield* sink.write({
        events: [runEvent("asked", "run.updated", { ...awaiting, outputSchema })],
      });
      yield* recovery.reconcile("startup");
      const continuation: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("continuation"),
        ordinal: 4,
        userMessageId: MessageId.make("message:continuation"),
        restartContinuationOfRunId: later.id,
        outputSchema,
        status: "running",
        completedAt: null,
      };
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: awaiting.threadId,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });

      const startWait = threads
        .waitForThread({
          threadId: awaiting.threadId,
          projectId: ProjectId.make("project:promoted"),
          runId: awaiting.id,
          untilOutput: true,
          timeoutMs: 1000,
        })
        .pipe(Effect.forkChild);
      // A workflow step reads an unfinished rerun as a stopped turn, so a timeout names the asked run.
      const early = yield* startWait;
      yield* TestClock.adjust(1000);
      expect(yield* Fiber.join(early)).toMatchObject({ timedOut: true, run: { id: awaiting.id } });

      const waiter = yield* startWait;
      yield* TestClock.adjust(0);
      yield* sink.write({
        events: [
          runEvent("continuation:done", "run.updated", {
            ...continuation,
            status: "completed",
            completedAt: now,
            output: { value: { built: true }, submittedAt: DateTime.formatIso(now) },
          }),
        ],
      });
      yield* TestClock.adjust(1000);
      const waited = yield* Fiber.join(waiter);
      expect({ timedOut: waited.timedOut, output: waited.run?.output?.value }).toEqual({
        timedOut: false,
        output: { built: true },
      });
    }).pipe(Effect.provide(layerRestartWait)),
);

it.effect(
  "waitForThread answers for a finished run while a restart reruns an earlier run's command",
  () =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const { threads, sink, now, awaiting, later, message, runEvent, messageEvent } =
        yield* seedAwaitedCommand();
      yield* recovery.reconcile("startup");
      const continuation: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("continuation"),
        ordinal: 4,
        userMessageId: MessageId.make("message:continuation"),
        restartContinuationOfRunId: later.id,
      };
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: awaiting.threadId,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [
          runEvent("continuation", "run.created", {
            ...continuation,
            status: "running",
            completedAt: null,
          }),
        ],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });
      const waitFor = (runId: RunId) =>
        threads.waitForThread({
          threadId: awaiting.threadId,
          projectId: ProjectId.make("project:promoted"),
          runId,
          untilDelegatedWorkSettled: true,
          timeoutMs: 1000,
        });

      const waiter = yield* waitFor(later.id).pipe(Effect.forkChild);
      yield* TestClock.adjust(1000);
      const waited = yield* Fiber.join(waiter);
      expect({ timedOut: waited.timedOut, resultRun: waited.resultRun?.id }).toEqual({
        timedOut: false,
        resultRun: later.id,
      });
      expect(runOutcome(waited.resultRun!)).toBe("completed");

      // The rerun command finishes and wakes the agent, which reports for the earlier run.
      const wake: OrchestrationV2Run = {
        ...awaiting,
        id: RunId.make("wake"),
        ordinal: 5,
        userMessageId: MessageId.make("message:wake"),
      };
      yield* sink.write({
        events: [
          runEvent("continuation-done", "run.updated", continuation),
          runEvent("wake", "run.created", wake),
          messageEvent("message:wake", {
            ...message,
            id: wake.userMessageId,
            runId: wake.id,
            notification: {
              source: { kind: "command", commandCount: 1 },
              outcome: "completed",
              summary: "Build finished",
            },
          }),
        ],
      });
      expect((yield* waitFor(later.id)).resultRun?.id).toBe(later.id);
      expect((yield* waitFor(awaiting.id)).resultRun?.id).toBe(wake.id);
    }).pipe(Effect.provide(layerRestartWait)),
);

it.effect("waitForThread answers for the continuation of a continuation of a finished run", () =>
  Effect.gen(function* () {
    const { threads, sink, awaiting, later, roster, runEvent } = yield* seedAwaitedCommand();
    const restartCancelledBackgroundWork = [
      {
        id: "build",
        kind: "shell" as const,
        label: "build",
        awaited: true as const,
        runId: awaiting.id,
      },
    ];
    const first: OrchestrationV2Run = {
      ...awaiting,
      id: RunId.make("continuation-1"),
      ordinal: 4,
      userMessageId: MessageId.make("message:continuation-1"),
      restartContinuationOfRunId: later.id,
      restartCancelledBackgroundWork,
    };
    const second: OrchestrationV2Run = {
      ...awaiting,
      id: RunId.make("continuation-2"),
      ordinal: 5,
      userMessageId: MessageId.make("message:continuation-2"),
      restartContinuationOfRunId: first.id,
    };
    yield* sink.write({
      events: [
        runEvent("lost-1", "run.updated", { ...later, restartCancelledBackgroundWork }),
        runEvent("continuation-1", "run.created", first),
        runEvent("continuation-2", "run.created", second),
        roster([]),
      ],
    });
    const waited = yield* threads.waitForThread({
      threadId: awaiting.threadId,
      projectId: ProjectId.make("project:promoted"),
      runId: second.id,
      untilDelegatedWorkSettled: true,
      timeoutMs: 1000,
    });
    expect({ timedOut: waited.timedOut, resultRun: waited.resultRun?.id }).toEqual({
      timedOut: false,
      resultRun: second.id,
    });
  }).pipe(Effect.provide(layerRestartWait)),
);

it.effect("waitForThread reports a removed queued run as cancelled, not a later wake's reply", () =>
  Effect.gen(function* () {
    const { sink, now, active, message, wait, endHost, runEvent, messageEvent } =
      yield* promotedMessage("completed");
    const removed = RunId.make("original");
    const wake: OrchestrationV2Run = {
      ...active,
      id: RunId.make("wake"),
      ordinal: 3,
      userMessageId: MessageId.make("message:wake"),
      status: "completed",
      completedAt: now,
    };
    yield* endHost;
    yield* sink.write({
      events: [
        messageEvent("removed", { ...message, runId: removed }),
        runEvent("wake", "run.created", wake),
        messageEvent("wake-message", {
          ...message,
          id: wake.userMessageId,
          runId: wake.id,
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Woke" },
        }),
      ],
    });
    const waited = yield* Fiber.join(yield* wait({ untilDelegatedWorkSettled: true }));
    expect(waited).toMatchObject({
      timedOut: false,
      run: { id: removed },
      resultRun: { id: removed, status: "cancelled" },
    });
  }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect("waitForThread waits only for the promoted message's own steer delivery", () =>
  Effect.gen(function* () {
    const { active, message, wait, endHost } = yield* promotedMessage("completed");
    const waiter = yield* wait({ untilDelegatedWorkSettled: true });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const steerEffect = (messageId: MessageId) => ({
      id: `effect:steer:${messageId}`,
      commandId: CommandId.make(`command:steer:${messageId}`),
      threadId: active.threadId,
      request: {
        type: "provider-turn.steer" as const,
        providerSessionId: ProviderSessionId.make("session"),
        providerThreadId: ProviderThreadId.make("provider-thread"),
        providerTurnId: ProviderTurnId.make("provider-turn"),
        messageId,
      },
    });
    yield* outbox.enqueue([steerEffect(message.id)]);
    const claimed = yield* outbox.claimNext({ workerId: "worker" });
    expect(Option.getOrThrow(claimed).id).toBe(steerEffect(message.id).id);
    yield* outbox.enqueue([steerEffect(MessageId.make("message:unrelated"))]);

    const awaiting = yield* Deferred.make<void>();
    const awaitActiveSteerDelivery = orchestrator.awaitActiveSteerDelivery;
    vi.spyOn(orchestrator, "awaitActiveSteerDelivery").mockImplementation((...args) =>
      Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(awaitActiveSteerDelivery(...args))),
    );
    yield* endHost;
    yield* Deferred.await(awaiting);
    yield* outbox.succeed({ effectId: steerEffect(message.id).id, workerId: "worker" });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(layerPromotedWait)),
);

it.effect("waitForThread follows a restart of the turn a promoted message joined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:promoted-restart");
    const threadId = ThreadId.make("thread:promoted-restart");
    const messageId = MessageId.make("message:promoted-restart");
    const run = (id: string, ordinal: number, status: string, continues?: RunId) =>
      ({
        id: RunId.make(id),
        ordinal,
        status,
        userMessageId: id === "original" ? messageId : MessageId.make(`message:${id}`),
        ...(continues === undefined ? {} : { restartContinuationOfRunId: continues }),
      }) as unknown as OrchestrationV2Run;
    const joined = run("joined", 1, "interrupted");
    const original = run("original", 2, "cancelled");
    let runs = [joined, original];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasUnreadSteer: () => Effect.succeed(false),
          // The continuation starts right as its effect stops being pending.
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: (candidate) =>
            Effect.sync(() => {
              if (candidate.id === joined.id) {
                runs = [joined, original, run("continued", 3, "completed", joined.id)];
              }
              return false;
            }),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: runs.filter(
                    (candidate) =>
                      filter?.runIds === undefined ||
                      filter.runIds.includes(candidate.id) ||
                      (candidate.restartContinuationOfRunId !== undefined &&
                        filter.runIds.includes(candidate.restartContinuationOfRunId)),
                  ),
                  messages: [{ id: messageId, runId: joined.id }],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const waited = yield* service.waitForThread({
      projectId,
      threadId,
      runId: original.id,
      timeoutMs: 60_000,
    });
    expect(waited).toMatchObject({ timedOut: false, run: { id: "continued" } });
  }),
);

it.effect("waitForThread holds for a later kept run's continuation beside an unrelated send", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-kept");
    const threadId = ThreadId.make("thread:thread-management:wait-kept");
    const runId = RunId.make("run:thread-management:wait-kept");
    const sendRunId = RunId.make(`${runId}:send`);
    const cutRunId = RunId.make(`${runId}:cut`);
    const run = (id: RunId, ordinal: number, status: string, started: boolean) =>
      ({
        id,
        ordinal,
        status,
        startedAt: started ? DateTime.makeUnsafe(ordinal * 1_000) : null,
        completedAt: DateTime.makeUnsafe(ordinal * 1_000 + 500),
      }) as unknown as OrchestrationV2Run;
    const declined = yield* Deferred.make<void>();
    const watched = yield* Queue.unbounded<RunId>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: (candidate) =>
            Effect.succeed(pending && candidate.id === cutRunId),
          awaitRestartContinuation: (candidate) =>
            Queue.offer(watched, candidate.id).pipe(Effect.andThen(Deferred.await(declined))),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              // The wake was cut before it produced anything, so the first run still answers.
              runs: [
                run(runId, 1, "completed", true),
                run(sendRunId, 2, "completed", true),
                run(cutRunId, 3, "cancelled", false),
              ],
              messages:
                filter?.messageRunIds === undefined
                  ? []
                  : [
                      {
                        id: `message:${sendRunId}`,
                        runId: sendRunId,
                        role: "user",
                        createdBy: "agent",
                      },
                      {
                        id: `message:${cutRunId}`,
                        runId: cutRunId,
                        role: "user",
                        delegatedCompletion: { parentRunId: runId },
                      },
                    ],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    const first = yield* Effect.raceFirst(
      Queue.take(watched),
      Fiber.join(fiber).pipe(Effect.as("returned early")),
    );
    expect(first).toBe(cutRunId);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    expect(yield* Fiber.join(fiber)).toMatchObject({ timedOut: false, resultRun: { id: runId } });
  }),
);

it.effect("waitForThread keeps waiting on a recovered question until its run is stopped", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-question");
    const threadId = ThreadId.make("thread:thread-management:wait-question");
    const runId = RunId.make("run:thread-management:wait-question");
    const watched = yield* Queue.unbounded<RunId>();
    const stopped = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.sync(() => pending),
          delegatedTaskResultPending: () => Effect.sync(() => pending),
          awaitRunInterrupt: (_threadId, id) =>
            Queue.offer(watched, id).pipe(Effect.andThen(Deferred.await(stopped))),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, ordinal: 1, status: "cancelled" }],
              messages: [],
              subagents: [],
              providerThreads: [],
              runtimeRequests: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    const first = yield* Effect.raceFirst(
      Queue.take(watched),
      Fiber.join(fiber).pipe(Effect.as("returned early")),
    );
    expect(first).toBe(runId);
    pending = false;
    yield* Deferred.succeed(stopped, undefined);
    expect(yield* Fiber.join(fiber)).toMatchObject({ timedOut: false, resultRun: { id: runId } });
  }),
);

it.effect.each(["already known", "new to the caller"] as const)(
  "waitForThread still lists the question of a run its server's restart cut (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:cut-question");
      const threadId = ThreadId.make("thread:thread-management:cut-question");
      const runId = RunId.make("run:thread-management:cut-question");
      const requestId = RuntimeRequestId.make("request:cut-question");
      const known = scenario === "already known";
      const waiting = yield* Deferred.make<void>();
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            delegatedWaitState,
            recoveredQuestionPending: (_threadId, run) => Effect.succeed(run.id === runId),
            awaitRunInterrupt: () =>
              Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
            streamStoredEventsFrom: () => Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, ordinal: 1, status: "cancelled", startedAt: "started" }],
                messages: [],
                subagents: [],
                providerThreads: [],
                runtimeRequests: [
                  { id: requestId, nodeId: "node:cut" },
                  { id: "request:earlier-run", nodeId: "node:earlier" },
                ].map((request) => ({
                  ...request,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                })),
                nodes: [
                  { id: "node:cut", runId },
                  { id: "node:earlier", runId: "run:earlier" },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const outcome = yield* Effect.raceFirst(
        service
          .waitForThread({
            projectId,
            threadId,
            runId,
            timeoutMs: 60 * 60 * 1_000,
            untilDelegatedWorkSettled: true,
            questionCursor: canonicalJsonDigest(known ? [requestId] : []),
          })
          .pipe(Effect.map((result) => result.pendingQuestionRequestIds)),
        Deferred.await(waiting).pipe(Effect.as("still waiting" as const)),
      );
      expect(outcome).toEqual(known ? "still waiting" : [requestId]);
    }),
);

it.effect("waitForThread on a cut run waits for the answer to its question", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-answer");
    const threadId = ThreadId.make("thread:thread-management:wait-answer");
    const runId = RunId.make("run:thread-management:wait-answer");
    const answerRunId = RunId.make("run:thread-management:wait-answer:2");
    const messageId = MessageId.make("async-answer:request:wait-answer");
    let answerStatus = "running";
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: [
                    {
                      id: runId,
                      ordinal: 1,
                      status: "cancelled",
                      startedAt: "started",
                      userMessageId: "message:wait-answer",
                    },
                    {
                      id: answerRunId,
                      ordinal: 2,
                      status: answerStatus,
                      startedAt: "started",
                      userMessageId: messageId,
                    },
                  ],
                  messages: [
                    { id: "message:wait-answer", runId, role: "user", createdBy: "user" },
                    { id: messageId, runId: answerRunId, role: "user", createdBy: "user" },
                  ],
                  turnItems: [
                    {
                      type: "user_input_request",
                      requestId: "request:wait-answer",
                      runId,
                      nodeId: null,
                    },
                  ],
                  subagents: [],
                  providerThreads: [],
                  runtimeRequests: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.join(fiber));
    answerStatus = "completed";
    yield* Queue.offer(events, {
      sequence: 1,
      event: {
        threadId,
        type: "run.updated",
        payload: { id: answerRunId, ordinal: 2, status: "completed" },
      },
    } as unknown as OrchestrationV2StoredEvent);
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      resultRun: { id: answerRunId },
    });
  }),
);

it.effect.each(["cut while waiting", "one blocker after another"] as const)(
  "waitForThread wakes when a continuation that became pending later is declined (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-late");
      const threadId = ThreadId.make("thread:thread-management:wait-late");
      const runId = RunId.make("run:thread-management:wait-late");
      const cut = scenario === "cut while waiting";
      const makeRun = (id: RunId, ordinal: number, status: string) =>
        ({ id, ordinal, status }) as unknown as OrchestrationV2Run;
      let runs = [makeRun(runId, 1, cut ? "running" : "completed")];
      const blockers = cut
        ? [runId]
        : [RunId.make(`${runId}:blocker-1`), RunId.make(`${runId}:blocker-2`)];
      const declined = new Map<RunId, Deferred.Deferred<void>>();
      for (const id of blockers) declined.set(id, yield* Deferred.make<void>());
      let pending: ReadonlyArray<RunId> = cut ? [] : blockers;
      const subscribed = yield* Deferred.make<void>();
      const watched = yield* Queue.unbounded<RunId>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: (run) => Effect.succeed(pending.includes(run.id)),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedTaskResultPending: (_threadId, _taskId, onPending) =>
              Effect.sync(() => {
                const blocker = pending[0];
                if (blocker === undefined) return false;
                onPending?.(makeRun(blocker, 2, "cancelled"));
                return true;
              }),
            awaitRestartContinuation: (run) =>
              Queue.offer(watched, run.id).pipe(
                Effect.andThen(Deferred.await(declined.get(run.id)!)),
              ),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                    messages: [],
                    subagents: [],
                    providerThreads: [],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      const fiber = yield* service
        .waitForThread({
          projectId,
          threadId,
          ...(cut ? { runId } : {}),
          timeoutMs: 60 * 60 * 1_000,
          untilDelegatedWorkSettled: !cut,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      if (cut) {
        runs = [makeRun(runId, 1, "cancelled")];
        pending = blockers;
        yield* Queue.offer(events, {
          sequence: 1,
          event: { threadId, type: "run.updated", payload: runs[0] },
        } as unknown as OrchestrationV2StoredEvent);
      }
      for (const blocker of blockers) {
        expect(yield* Queue.take(watched)).toBe(blocker);
        pending = pending.filter((id) => id !== blocker);
        yield* Deferred.succeed(declined.get(blocker)!, undefined);
      }

      expect(yield* Fiber.join(fiber)).toMatchObject({ timedOut: false, run: { id: runId } });
    }),
);

it.effect.each([
  "live",
  "no-match",
  "no-match-clear",
  "no-session",
  "unsupported-runtime",
] as const)(
  "marks background work awaited on the thread's active provider thread with state %s",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:background-wait");
      const providerThreadId = ProviderThreadId.make("provider-thread:background-wait");
      const providerSessionId = ProviderSessionId.make("provider-session:background-wait");
      const driver = ProviderDriverKind.make("claudeAgent");
      const now = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "tests", kind: "command" }],
        contextUsage: null,
        nativeMetadata: null,
        createdAt: now,
        updatedAt: now,
      };
      const calls: Array<{ providerThreadId: ProviderThreadId; awaited: boolean }> = [];
      const runtime = {
        driver,
        providerSessionId,
        ...(state === "unsupported-runtime"
          ? {}
          : {
              awaitBackgroundTasks: (input: {
                readonly providerThread: OrchestrationV2ProviderThread;
                readonly taskIds: ReadonlyArray<string>;
                readonly awaited: boolean;
              }) =>
                Effect.sync(() => {
                  calls.push({
                    providerThreadId: input.providerThread.id,
                    awaited: input.awaited,
                  });
                  return { matched: input.taskIds.filter((taskId) => taskId === "tests") };
                }),
            }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    deletedAt: null,
                    activeProviderThreadId: providerThreadId,
                  },
                  providerThreads: [providerThread],
                } as unknown as OrchestrationV2ThreadProjection),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(state === "no-session" ? Option.none() : Option.some(runtime)),
            }),
          ),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const result = yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        return yield* service
          .awaitBackgroundTasks({
            threadId,
            taskIds: state.startsWith("no-match") ? ["finished"] : ["tests", "finished"],
            awaited: state !== "no-match-clear",
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(Layer.merge(layerTest, ThreadCommandExecutor.layer)));

      if (state === "live") {
        expect(result).toMatchObject({
          success: { matched: ["tests"], unmatched: ["finished"] },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true }]);
      } else if (state === "no-match") {
        expect(result).toMatchObject({
          failure: { _tag: "ThreadManagementBackgroundWaitError", reason: "unmatched" },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true }]);
      } else if (state === "no-match-clear") {
        expect(result).toMatchObject({ success: { matched: [], unmatched: ["finished"] } });
        expect(calls).toEqual([{ providerThreadId, awaited: false }]);
      } else {
        expect(result).toMatchObject({
          failure: {
            _tag: "ThreadManagementBackgroundWaitError",
            reason: state === "no-session" ? "unavailable" : "unsupported",
          },
        });
        expect(calls).toEqual([]);
      }
    }),
);

it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "interrupted" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "replayed-notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "failed-notification", settles: false },
  { status: "completed" as const, followUp: "held-notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
  // Send now cancels the queued run; its message joins the run that asked to settle.
  { status: "completed" as const, followUp: "promoted-to-steer", settles: true },
  // A delegated-completion wake cancelled unstarted because the turn already took the result.
  { status: "completed" as const, followUp: "cancelled-delegated", settles: true },
  { status: "completed" as const, followUp: "stopped-delegated", settles: false },
])("closeAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const runs = [{ id: runId, ordinal: 1, status, userMessageId: MessageId.make("original") }];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<string> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          delegatedWaitState,
          recoveredQuestionPending: () => Effect.succeed(false),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.throughSequence !== undefined
              ? Stream.empty
              : Stream.fromEffect(
                  Deferred.succeed(subscribed, undefined).pipe(
                    Effect.andThen(input?.liveOnly ?? Effect.void),
                  ),
                ).pipe(Stream.drain, Stream.concat(Stream.fromQueue(events))),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          closeThreadIfUnchanged: ({ commandId }) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId,
                  commandType: "thread.settle",
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId,
                  commandType: "thread.settle",
                  detail: "Thread is still running",
                });
              }
              dispatched.push("thread.settle");
              return "applied" as const;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* buildService(layerTest);
    const fiber = yield* service
      .closeAfterRun({ action: "settle", projectId, threadId, runId })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" || followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

it.effect("an agent's repeated settles leave only the newest one waiting for its turn", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:repeated-settle");
    const threadId = ThreadId.make("thread:thread-management:repeated-settle");
    const runId = RunId.make("run:thread-management:repeated-settle");
    const waiting = yield* Queue.unbounded<void>();
    const stopped = yield* Queue.unbounded<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              activeRunId: runId,
            } as OrchestrationV2ThreadShell),
          getThreadEventSequence: () =>
            Queue.offer(waiting, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Queue.offer(stopped, undefined)),
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const settle = (id: string) =>
        service.closeThread({
          action: "settle",
          threadId,
          commandId: CommandId.make(id),
          byOwnAgent: true,
        });
      yield* settle("settle-1");
      yield* Queue.take(waiting);
      yield* settle("settle-2");
      yield* Queue.take(waiting);
      yield* Queue.take(stopped);
      expect(yield* Queue.size(stopped)).toBe(0);
    }).pipe(Effect.provide(layerTest));
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.
it.effect.each(["steer", "promoted_queued_to_steer"] as const)(
  "closeAfterRun keeps the thread open after a %s read once the settle was requested",
  (inputIntent) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-steer");
      const threadId = ThreadId.make("thread:thread-management:settle-after-steer");
      const runId = RunId.make("run:thread-management:settle-after-steer");
      yield* TestClock.adjust(Duration.millis(60_000));
      const dispatched: Array<string> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            delegatedWaitState,
            recoveredQuestionPending: () => Effect.succeed(false),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: "original" }],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent,
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            closeThreadIfUnchanged: () =>
              Effect.sync(() => {
                dispatched.push("thread.settle");
                return "applied" as const;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* buildService(layerTest);
      yield* service.closeAfterRun({ action: "settle", projectId, threadId, runId });
      expect(dispatched).toEqual([]);
    }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a process another working thread shares and only ends this turn",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "still settles a finished run's background work in a shared process",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    settledRun: true,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "detaches when a sibling starts a turn just before the session is released",
    others: [] as ReadonlyArray<string>,
    killed: false,
    siblingBusy: true,
    expected: { outcome: "shared", sharedWithThreadIds: [] },
    teardown: ["release", "detach"],
  },
  {
    name: "reports a teardown that has not finished in time as still releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, expected, teardown, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:thread-management:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const queueStartsAfter: Array<RunId> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(true),
          otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
          releaseUnlessBusy: ({ retireProcess }) =>
            Effect.sync(() => teardowns.push(retireProcess ? "release" : "keep process")).pipe(
              Effect.andThen(
                "releaseHangs" in row ? Effect.never : Effect.succeed(!("siblingBusy" in row)),
              ),
            ),
          detach: () =>
            Effect.sync(() => teardowns.push("detach")).pipe(
              Effect.andThen(Deferred.succeed(tornDown, undefined)),
              Effect.asVoid,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "settledRun" in row ? "completed" : "running",
                  activeAttemptId: "attempt",
                },
                // A queued follow-up neither supersedes the request nor becomes the target.
                { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: "provider-turn:force-stop",
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "settledRun" in row ? "completed" : "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
          startQueuedRunAfterRunEnd: (input) =>
            Effect.sync(() => {
              queueStartsAfter.push(input.runId);
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(killed),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stopping)).toEqual(expected);
      expect(dispatched).toMatchObject([
        {
          type: "thread.background-work.settle",
          providerThreadId,
          reason: "Force stopped by user",
        },
      ]);
      // Only the run Force stop ends owes the queue a start it must see before closing sessions.
      expect(queueStartsAfter).toEqual("settledRun" in row ? [] : [runId]);
      if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
      expect(teardowns).toEqual(teardown);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

it.effect(
  "admits two transcript exports at a time and frees a slot on failure or interruption",
  () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const gates = new Map(
        ["a", "b", "c", "d", "e", "f"].map((id) => [
          id,
          Deferred.makeUnsafe<void, Orchestrator.OrchestratorV2Error>(),
        ]),
      );
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getTranscriptByteFloor: () => Effect.succeed(0),
            getThreadSnapshot: (threadId) =>
              Queue.offer(started, threadId).pipe(
                Effect.andThen(Deferred.await(gates.get(threadId)!)),
                Effect.as({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  projection: {
                    thread: { id: threadId, title: threadId },
                    updatedAt: DateTime.makeUnsafe(0),
                    visibleTurnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection,
                }),
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const exportThread = (id: string) =>
          threads.getThreadTranscript(ThreadId.make(id)).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
            }),
            Effect.forkChild({ startImmediately: true }),
          );
        const a = yield* exportThread("a");
        const b = yield* exportThread("b");
        const c = yield* exportThread("c");
        const d = yield* exportThread("d");
        const e = yield* exportThread("e");
        const f = yield* exportThread("f");
        expect(yield* Queue.takeAll(started)).toEqual(["a", "b"]);

        yield* Fiber.interrupt(c);
        yield* Deferred.fail(
          gates.get("a")!,
          new Orchestrator.OrchestratorProjectionError({ threadId: ThreadId.make("a"), cause: "" }),
        );
        expect(yield* Queue.take(started)).toBe("d");
        yield* Fiber.interrupt(b);
        expect(yield* Queue.take(started)).toBe("e");
        yield* Deferred.succeed(gates.get("d")!, undefined);
        expect(yield* Queue.take(started)).toBe("f");
        yield* Deferred.succeed(gates.get("e")!, undefined);
        yield* Deferred.succeed(gates.get("f")!, undefined);

        expect((yield* Fiber.await(a))._tag).toBe("Failure");
        expect((yield* Fiber.join(d)).threadId).toBe("d");
        expect((yield* Fiber.join(e)).threadId).toBe("e");
        expect((yield* Fiber.join(f)).threadId).toBe("f");
        expect(yield* Queue.size(started)).toBe(0);
      }).pipe(Effect.provide(layerTest));
    }),
);

const layerStopHistory = Layer.suspend(() => {
  const layerDb = SqlitePersistence.layerMemory;
  return ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      ProviderReplayHarness.layerWithRegistry(
        { name: "stop-remote-history" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: layerDb, runEffectWorker: false },
      ),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer),
    Layer.provideMerge(layerDb),
  );
});

const stopHistoryId = ThreadId.make("thread:stop-remote-history");
const finishedRemoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:there"),
  label: "Box",
  stoppedThere: true,
};
const delegatedTaskEvent = (
  id: string,
  now: DateTime.Utc,
  fields: Partial<OrchestrationV2Subagent>,
) => ({
  id: EventId.make(`task:${id}:${fields.status ?? "completed"}`),
  type: "subagent.updated" as const,
  threadId: stopHistoryId,
  occurredAt: now,
  payload: {
    id: NodeId.make(id),
    threadId: stopHistoryId,
    runId: null,
    parentNodeId: NodeId.make("parent-node"),
    origin: "app_owned" as const,
    createdBy: "agent" as const,
    driver: TEST_PROVIDER_DRIVER,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Do child work",
    title: null,
    model: null,
    status: "completed" as const,
    result: "Done",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...fields,
  },
});

it.effect("stopDelegatedTasks stops running work before finished remote tasks at any depth", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const childId = ThreadId.make(`${stopHistoryId}:child`);
    const nestedId = ThreadId.make(`${stopHistoryId}:nested`);
    const nestedTask = delegatedTaskEvent("nested-remote", now, {
      threadId: nestedId,
      remoteChild: finishedRemoteChild,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("parent", makeThread(stopHistoryId, now)),
        threadCreatedEvent("child", makeThread(childId, now)),
        runEvent("child-run", "run.created", makeRun(childId, RunId.make("child-run"), now)),
        delegatedTaskEvent("remote-old", now, { remoteChild: finishedRemoteChild }),
        delegatedTaskEvent("remote-new", now, {
          remoteChild: finishedRemoteChild,
          startedAt: DateTime.add(now, { seconds: 1 }),
        }),
        // Walked before the running tasks, with a finished remote task of its own.
        threadCreatedEvent("nested", makeThread(nestedId, now)),
        { ...nestedTask, threadId: nestedId },
        delegatedTaskEvent("nested", now, {
          childThreadId: nestedId,
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 1 }),
          completedAt: null,
        }),
        delegatedTaskEvent("running", now, {
          childThreadId: childId,
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 2 }),
          completedAt: null,
        }),
        delegatedTaskEvent("remote-running", now, {
          remoteChild: { ...finishedRemoteChild, stoppedThere: undefined },
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 3 }),
          completedAt: null,
        }),
      ],
    });
    const sent: Array<unknown> = [];
    yield* threads.stopDelegatedTasks({
      threadId: stopHistoryId,
      commandId: CommandId.make("stop"),
      remoteDispatch: (command) =>
        Effect.gen(function* () {
          const childStop = yield* receipts.getByCommandId(CommandId.make(`stop:stop:${childId}`));
          const nestedStop = yield* receipts.getByCommandId(
            CommandId.make(`stop:stop:nested-remote`),
          );
          sent.push({
            command,
            childStopped: Option.isSome(childStop),
            nestedRemoteStopped: Option.isSome(nestedStop),
          });
          return yield* orchestrator.dispatch(command);
        }).pipe(Effect.orDie),
    });
    expect(sent).toMatchObject([
      {
        command: { type: "delegated_task.remote.complete", taskId: "remote-running" },
        childStopped: true,
        nestedRemoteStopped: false,
      },
      {
        command: { type: "delegated_task.remote.stop", taskId: "remote-old" },
        childStopped: true,
      },
      {
        command: { type: "delegated_task.remote.stop", taskId: "remote-new" },
        childStopped: true,
      },
    ]);
    const nested = yield* threads.getThreadRecords(nestedId, ["subagents"]);
    expect(nested.subagents[0]?.remoteChild?.stoppedThere).toBe(false);
  }).pipe(Effect.provide(layerStopHistory)),
);

it.effect(
  "a stopDelegatedTasks retried after its events are pruned stops no remote task again",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const startedAt = DateTime.add(now, { seconds: 1 });
      yield* sink.write({
        events: [
          threadCreatedEvent("parent", makeThread(stopHistoryId, now)),
          delegatedTaskEvent("finished", now, { remoteChild: finishedRemoteChild }),
          delegatedTaskEvent("finishing", now, {
            remoteChild: { ...finishedRemoteChild, stoppedThere: undefined },
            status: "running",
            result: null,
            startedAt,
            completedAt: null,
          }),
        ],
      });
      const stop = { threadId: stopHistoryId, commandId: CommandId.make("stop") };
      yield* threads.stopDelegatedTasks({
        ...stop,
        remoteDispatch: (command) =>
          Effect.gen(function* () {
            // Its result lands after Stop read it as running.
            if (command.type === "delegated_task.remote.complete") {
              yield* sink
                .write({
                  events: [
                    delegatedTaskEvent("finishing", now, {
                      remoteChild: finishedRemoteChild,
                      startedAt,
                    }),
                  ],
                })
                .pipe(Effect.orDie);
            }
            return yield* orchestrator.dispatch(command);
          }),
      });
      yield* sql`DELETE FROM orchestration_events`;

      yield* threads.stopDelegatedTasks(stop);
      const { subagents } = yield* threads.getThreadRecords(stopHistoryId, ["subagents"]);
      expect(subagents.map((task) => [task.id, task.remoteChild?.stopCount])).toEqual([
        ["finished", 1],
        ["finishing", 1],
      ]);
    }).pipe(Effect.provide(layerStopHistory)),
);

it.effect("waiting on the latest run of a long thread reads only its newest runs", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:long-wait");
    const thread = makeThread(threadId, now);
    const ended = (ordinal: number) =>
      makeRun(threadId, RunId.make(`run:${ordinal}`), now, {
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      });
    const target = makeRun(threadId, RunId.make("run:target"), now, {
      ordinal: 41,
      status: "running",
      startedAt: now,
    });
    const created = (run: OrchestrationV2Run) => runEvent(`created:${run.id}`, "run.created", run);
    const numbered = (from: number) => Array.from({ length: 40 }, (_, index) => from + index);
    yield* sink.write({
      events: [
        threadCreatedEvent("created", thread),
        ...numbered(1).map((ordinal) => created(ended(ordinal))),
        created(target),
      ],
    });
    const read = orchestrator.getThreadRecords;
    const firstRead = yield* Deferred.make<void>();
    const reads = vi
      .spyOn(orchestrator, "getThreadRecords")
      .mockImplementation((...args) =>
        read(...args).pipe(Effect.tap(() => Deferred.succeed(firstRead, undefined))),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => reads.mockRestore()));
    const waiter = yield* threads
      .waitForThread({ threadId, projectId: thread.projectId, timeoutMs: 60_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(firstRead);
    expect(waiter.pollUnsafe()).toBeUndefined();
    const runReads = reads.mock.calls.filter(([, fields]) => fields.includes("runs"));
    expect(runReads).not.toHaveLength(0);
    for (const [, , filter] of runReads) expect(filter?.latestRunLimit).toBeDefined();

    // More runs than one read returns now follow the one this wait is about.
    yield* sink.write({ events: numbered(42).map((ordinal) => created(ended(ordinal))) });
    yield* sink.write({
      events: [
        runEvent("target-ended", "run.updated", {
          ...target,
          status: "completed",
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: target.id, status: "completed" },
    });
    expect(
      yield* threads.waitForThread({ threadId, projectId: thread.projectId, timeoutMs: 1_000 }),
    ).toMatchObject({ timedOut: false, run: { id: "run:81" } });
  }).pipe(Effect.scoped, Effect.provide(layerPromotedWait)),
);

it.effect("interruptThread reports a named run that finishes between its two reads", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:interrupt-race");
    const thread = makeThread(threadId, now);
    const run = makeRun(threadId, RunId.make("run:named"), now, {
      status: "running",
      startedAt: now,
    });
    yield* sink.write({
      events: [threadCreatedEvent("created", thread), runEvent("running", "run.created", run)],
    });
    const finish = sink.write({
      events: [runEvent("ended", "run.updated", { ...run, status: "completed", completedAt: now })],
    });
    const read = orchestrator.getThreadRecords;
    const finishFirst = vi
      .spyOn(orchestrator, "getThreadRecords")
      .mockImplementationOnce((...args) =>
        read(...args).pipe(Effect.tap(() => finish.pipe(Effect.orDie))),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => finishFirst.mockRestore()));

    const named = {
      projectId: thread.projectId,
      threadId,
      commandId: CommandId.make("interrupt"),
    };
    expect(yield* threads.interruptThread({ ...named, runId: run.id })).toMatchObject({
      type: "already_terminal",
      run: { id: run.id, status: "completed" },
    });
    expect(yield* threads.interruptThread(named)).toEqual({ type: "no_active_run" });
  }).pipe(Effect.scoped, Effect.provide(layerPromotedWait)),
);

it.effect("a background wait does not read the provider threads of the thread's subagents", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:coordinator");
    const providerThread = makeProviderThread(
      threadId,
      ProviderThreadId.make("provider-thread:coordinator"),
      now,
      { providerSessionId: ProviderSessionId.make("session:coordinator") },
    );
    const childThreadId = ThreadId.make("thread:finished-child");
    const childProviderThread = makeProviderThread(
      childThreadId,
      ProviderThreadId.make("provider-thread:finished-child"),
      now,
    );
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "coordinator",
          makeThread(threadId, now, { activeProviderThreadId: providerThread.id }),
        ),
        providerThreadUpdatedEvent("coordinator-provider-thread", providerThread),
        threadCreatedEvent("child", makeThread(childThreadId, now)),
        providerThreadUpdatedEvent("child-provider-thread", childProviderThread),
        {
          id: EventId.make("task"),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: NodeId.make("task"),
            threadId,
            runId: null,
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver: TEST_PROVIDER_DRIVER,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            providerThreadId: childProviderThread.id,
            childThreadId,
            nativeTaskRef: null,
            prompt: "Do child work",
            title: null,
            model: null,
            status: "completed",
            result: "Done",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const open = vi.spyOn(sessions, "get").mockReturnValue(
      Effect.succeedSome({
        awaitBackgroundTasks: ({ taskIds }: { readonly taskIds: ReadonlyArray<string> }) =>
          Effect.succeed({ matched: taskIds }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => open.mockRestore()));
    // Reading this provider thread fails.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = '{"obsolete":true}' WHERE provider_thread_id = ${childProviderThread.id}`;

    expect(
      yield* threads.awaitBackgroundTasks({ threadId, taskIds: ["build"], awaited: true }),
    ).toMatchObject({ matched: ["build"], unmatched: [] });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(layerPromotedWait, SqlitePersistence.layerMemory)),
  ),
);
