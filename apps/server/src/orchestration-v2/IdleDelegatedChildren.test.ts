import { assert, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "idle-delegated-children" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

function makeThread(
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection: modelSelection,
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
    ...overrides,
  };
}

function makeRun(
  threadId: ThreadId,
  runId: RunId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  const status = overrides.status ?? "completed";
  return {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: null,
    requestedAt: now,
    startedAt: status === "starting" || status === "queued" ? null : now,
    completedAt: status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeProviderThread(
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  return {
    id: providerThreadId,
    driver: driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeNode(
  threadId: ThreadId,
  nodeId: NodeId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ThreadProjection["nodes"][number]> = {},
): OrchestrationV2ThreadProjection["nodes"][number] {
  const status = overrides.status ?? "running";
  return {
    id: nodeId,
    threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "assistant_message",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    ...overrides,
  };
}

function threadCreatedEvent(
  eventId: string,
  thread: OrchestrationV2AppThread,
  occurredAt: DateTime.Utc = thread.createdAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> {
  return {
    id: EventId.make(eventId),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
    occurredAt,
    payload: thread,
  };
}

function runEvent(
  eventId: string,
  type: "run.created" | "run.updated",
  run: OrchestrationV2Run,
  occurredAt: DateTime.Utc = run.requestedAt,
): Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" | "run.updated" }> {
  return {
    id: EventId.make(eventId),
    type,
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt,
    payload: run,
  };
}

it.effect("lists as idle only the delegated children Stop has nothing to do for", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const parentId = ThreadId.make("thread:idle-children");
    const childId = (state: string) => ThreadId.make(`thread:idle-children:${state}`);
    const delegate = (parentId: ThreadId, childId: ThreadId) => {
      const taskId = NodeId.make(`task:${childId}`);
      return [
        threadCreatedEvent(`created:${childId}`, makeThread(childId, now)),
        runEvent(
          `run:${childId}`,
          "run.created",
          makeRun(childId, RunId.make(`run:${childId}`), now),
        ),
        {
          id: EventId.make(taskId),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId: parentId,
            runId: null,
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: childId,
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
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    };
    const laterRun = (threadId: ThreadId, overrides: Parameters<typeof makeRun>[3]) =>
      runEvent(
        `later:${threadId}`,
        "run.created",
        makeRun(threadId, RunId.make(`later:${threadId}`), now, { ordinal: 2, ...overrides }),
      );
    const changed = (id: ThreadId, overrides: Parameters<typeof makeThread>[2]) => [
      threadCreatedEvent(`changed:${id}`, makeThread(id, now, overrides)),
    ];
    const backgroundTask = (id: ThreadId, overrides: Parameters<typeof makeProviderThread>[3]) =>
      ({
        id: EventId.make(`provider:${id}`),
        type: "provider-thread.updated",
        threadId: id,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: makeProviderThread(id, ProviderThreadId.make(`provider:${id}`), now, {
          pendingBackgroundTasks: [{ taskId: "shell", kind: "command" }],
          ...overrides,
        }),
      }) satisfies OrchestrationV2DomainEvent;
    const states: Record<string, (id: ThreadId) => ReadonlyArray<OrchestrationV2DomainEvent>> = {
      finished: () => [],
      unreadable: () => [],
      "unreadable-link": () => [],
      running: (id) => [laterRun(id, { status: "running" })],
      queued: (id) => [laterRun(id, { status: "queued" })],
      failed: (id) => [laterRun(id, { status: "failed" })],
      cancelled: (id) => [laterRun(id, { status: "cancelled" })],
      "owed-wake": (id) => [
        laterRun(id, {
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: MessageId.make("wake"), taskIds: [] },
          },
        }),
      ],
      "open-item": (id) => [
        {
          id: EventId.make(`item:${id}`),
          type: "turn-item.updated",
          threadId: id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${id}`),
            threadId: id,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "dynamic_tool",
            toolName: "mcp__test_tool",
            input: {},
            output: null,
          },
        },
      ],
      "background-task": (id) => [backgroundTask(id, {})],
      "node-background-task": (id) => {
        const node = makeNode(id, NodeId.make(`node:${id}`), now, { status: "completed" });
        return [
          {
            id: EventId.make(`node:${id}`),
            type: "node.updated",
            threadId: id,
            nodeId: node.id,
            occurredAt: now,
            payload: node,
          },
          backgroundTask(id, { appThreadId: null, ownerNodeId: node.id }),
        ];
      },
      "limit-recovery": (id) =>
        changed(id, {
          limitRecovery: { runId: RunId.make(`run:${id}`), resetAt: nowIso, autoResume: true },
        }),
      "watched-pull-request": (id) =>
        changed(id, {
          pullRequests: [
            {
              host: "github.com",
              repository: "acme/app",
              number: 1,
              url: "https://github.com/acme/app/pull/1",
              source: "agent",
              linkedAt: nowIso,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: nowIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: nowIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        }),
      // Its own delegate may still be running.
      nested: (id) => delegate(id, ThreadId.make("thread:idle-children:grandchild")),
    };
    for (const event of [
      threadCreatedEvent("parent", makeThread(parentId, now)),
      ...Object.entries(states).flatMap(([state, events]) => [
        ...delegate(parentId, childId(state)),
        ...events(childId(state)),
      ]),
    ]) {
      yield* store.apply(event);
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{'
      WHERE thread_id = ${childId("unreadable")}`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('["bad"]'))
      WHERE thread_id = ${childId("unreadable-link")}`;

    assert.deepEqual(
      [...(yield* store.listIdleAppOwnedChildThreadIds(parentId))],
      [childId("finished")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stopDelegatedTasks reads no finished child on its own", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const now = yield* DateTime.now;
    const stopFamily = Effect.fnUntraced(function* (finished: number) {
      const parentId = ThreadId.make(`thread:stop-${finished}`);
      // Its own records look finished, but the parent's task is still running.
      const busyId = ThreadId.make(`${parentId}:busy`);
      const childIds = [
        ...Array.from({ length: finished }, (_, index) => ThreadId.make(`${parentId}:${index}`)),
        busyId,
      ];
      for (const event of [
        threadCreatedEvent(parentId, makeThread(parentId, now)),
        ...childIds.flatMap((childId) => [
          threadCreatedEvent(`created:${childId}`, makeThread(childId, now)),
          runEvent(`run:${childId}`, "run.created", makeRun(childId, RunId.make(childId), now)),
          {
            id: EventId.make(`task:${childId}`),
            type: "subagent.updated" as const,
            threadId: parentId,
            occurredAt: now,
            payload: {
              id: NodeId.make(`task:${childId}`),
              threadId: parentId,
              runId: null,
              parentNodeId: NodeId.make("parent-node"),
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: childId,
              nativeTaskRef: null,
              prompt: "Do child work",
              title: null,
              model: null,
              status: childId === busyId ? ("running" as const) : ("completed" as const),
              result: childId === busyId ? null : "Done",
              startedAt: now,
              completedAt: childId === busyId ? null : now,
              updatedAt: now,
            },
          },
        ]),
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>) {
        yield* store.apply(event);
      }
      let queries = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "sqlite") queries += 1;
          return new Tracer.NativeSpan(options);
        },
      });
      const commandId = CommandId.make(parentId);
      yield* threads
        .stopDelegatedTasks({ threadId: parentId, commandId })
        .pipe(Effect.withTracer(tracer));
      const stopped = yield* receipts.getByCommandId(CommandId.make(`${commandId}:stop:${busyId}`));
      expect(Option.isSome(stopped)).toBe(true);
      return queries;
    });
    // The first stop also fills caches.
    yield* stopFamily(2);
    const one = yield* stopFamily(1);
    expect(one).toBeGreaterThan(0);
    expect(yield* stopFamily(20)).toBe(one);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stopDelegatedTasks stops a finished child that starts again during the stop", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const now = yield* DateTime.now;
    const parentId = ThreadId.make("thread:stop-restarted");
    const childId = ThreadId.make("thread:stop-restarted:child");
    const task = {
      threadId: parentId,
      runId: null,
      parentNodeId: NodeId.make("parent-node"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      nativeTaskRef: null,
      prompt: "Do child work",
      title: null,
      model: null,
      startedAt: now,
      updatedAt: now,
    };
    const finishedTask = {
      ...task,
      id: NodeId.make("task:restarted"),
      childThreadId: childId,
      status: "completed" as const,
      result: "Done",
      completedAt: now,
    };
    const remoteTask = {
      ...task,
      id: NodeId.make("task:remote"),
      childThreadId: null,
      remoteChild: {
        environmentId: EnvironmentId.make("env:remote"),
        threadId: ThreadId.make("thread:remote"),
        label: "Remote",
      },
      status: "running" as const,
      result: null,
      completedAt: null,
    };
    for (const event of [
      threadCreatedEvent("parent", makeThread(parentId, now)),
      threadCreatedEvent("child", makeThread(childId, now)),
      runEvent("run", "run.created", makeRun(childId, RunId.make("run:child"), now)),
      ...[finishedTask, remoteTask].map((payload) => ({
        id: EventId.make(payload.id),
        type: "subagent.updated" as const,
        threadId: parentId,
        occurredAt: now,
        payload,
      })),
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>) {
      yield* store.apply(event);
    }
    const commandId = CommandId.make("stop-restarted");
    yield* threads.stopDelegatedTasks({
      threadId: parentId,
      commandId,
      remoteDispatch: () =>
        store
          .apply(
            runEvent(
              "restarted",
              "run.created",
              makeRun(childId, RunId.make("run:restarted"), now, { ordinal: 2, status: "running" }),
            ),
          )
          .pipe(Effect.orDie, Effect.as({ sequence: 1, storedEvents: [], sessionEvents: [] })),
    });
    const stopped = yield* receipts.getByCommandId(CommandId.make(`${commandId}:stop:${childId}`));
    expect(Option.isSome(stopped)).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);
