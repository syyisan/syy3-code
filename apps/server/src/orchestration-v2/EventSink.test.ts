import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

const providerInstanceId = ProviderInstanceId.make("codex");

const makeThread = (id: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project"),
  title: "Thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastVisitedAt: null,
});

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const source = makeThread(sourceId, now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a planned merge-back whose fork was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const targetId = ThreadId.make("merge-target");
    const planMergeBack = (sourceId: ThreadId) => ({
      commandId: CommandId.make(`merge:${sourceId}`),
      commandType: "thread.merge_back",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make(`transfer:${sourceId}`),
          type: "context-transfer.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            id: ContextTransferId.make(`transfer:${sourceId}`),
            type: "merge_back" as const,
            sourceThreadId: sourceId,
            targetThreadId: targetId,
            sourcePoint: { threadId: sourceId },
            basePoint: null,
            sourceProviderInstanceId: providerInstanceId,
            targetProviderInstanceId: providerInstanceId,
            targetRunId: null,
            status: "pending" as const,
            resolution: null,
            createdBy: "user" as const,
            error: null,
            createdAt: now,
            updatedAt: now,
            consumedAt: null,
          },
        },
      ],
    });
    const liveId = ThreadId.make("merge-live");
    const deletedId = ThreadId.make("merge-deleted");
    yield* sink.write({
      events: [targetId, liveId, deletedId].map((id) => ({
        id: EventId.make(`created:${id}`),
        type: "thread.created" as const,
        threadId: id,
        occurredAt: now,
        payload: makeThread(id, now),
      })),
    });
    const planned = planMergeBack(deletedId);
    yield* sink.write({
      events: [
        {
          id: EventId.make("merge-source-deleted"),
          type: "thread.deleted",
          threadId: deletedId,
          occurredAt: now,
          payload: { ...makeThread(deletedId, now), deletedAt: now },
        },
      ],
    });

    const rejected = yield* sink.commitCommand(planned);
    assert.equal(rejected.receipt.status, "rejected");
    assert.include(rejected.receipt.error ?? "", "merge back");
    assert.isFalse(rejected.committed);
    assert.isTrue((yield* sink.commitCommand(planMergeBack(liveId))).committed);

    const { contextTransfers } = yield* projections.getThreadRecords(targetId, [
      "contextTransfers",
    ]);
    assert.deepEqual(
      contextTransfers.map((transfer) => transfer.sourceThreadId),
      [liveId],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("late-usage-provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens: 22_468 },
      nativeMetadata: {
        deliveredInstructions: { nativeThreadId: "late-usage-native", instructions: "digest" },
      },
      createdAt: settledAt,
      updatedAt: settledAt,
    };
    const runId = RunId.make("late-usage-run");
    const providerThreadUpdate = (
      id: string,
      payload: OrchestrationV2ProviderThread,
      fromRun: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "provider-thread.updated",
      threadId,
      ...(fromRun ? { runId } : {}),
      driver,
      providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("late-usage-thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: settledAt,
          payload: makeThread(threadId, settledAt),
        },
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11, after a compaction dropped T3's delivered
    // instructions; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          {
            ...thread,
            status: "idle",
            contextUsage: { usedTokens: 22_521 },
            nativeMetadata: null,
            updatedAt: at(11),
          },
          false,
        ),
        active: write("active", thread, true),
        closing: write("closing", { ...thread, updatedAt: at(10) }, true),
        settle: sink.writeWithEffects({
          keepStoredContextUsage: true,
          effects: [],
          events: [
            providerThreadUpdate(
              `${name}-settled`,
              { ...thread, status: "idle", updatedAt: at(15) },
              false,
            ),
          ],
        }),
        stored: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(({ providerThreads }) =>
              providerThreads.find((candidate) => candidate.id === thread.id),
            ),
          ),
      };
    };

    // The report is stored while the run's snapshots are still queued.
    const reportFirst = runTurn("report-first");
    yield* reportFirst.report;
    yield* reportFirst.active;
    yield* reportFirst.closing;
    yield* reportFirst.settle;
    const storedFirst = yield* reportFirst.stored;
    assert.equal(storedFirst?.contextUsage?.usedTokens, 22_521);
    assert.isUndefined(storedFirst?.nativeMetadata?.deliveredInstructions);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal((yield* reportLast.stored)?.contextUsage?.usedTokens, 22_521);

    // A compaction resets usage in the closing snapshot, in the same tick as the run's last update.
    const compacted = runTurn("compacted");
    yield* compacted.closing;
    yield* sink.write({
      events: [
        providerThreadUpdate(
          "compacted-reset",
          {
            ...providerThread,
            id: ProviderThreadId.make("compacted"),
            contextUsage: null,
            updatedAt: at(10),
          },
          true,
        ),
      ],
    });
    yield* compacted.settle;
    assert.isUndefined((yield* compacted.stored)?.contextUsage?.usedTokens);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("streams reactors every event they read in commit order across replay and live", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:reactor-stream"), now);
    const base = (id: string) => ({
      id: EventId.make(`event:reactor-stream:${id}`),
      threadId: thread.id,
      occurredAt: now,
    });
    const message = (id: string): OrchestrationV2DomainEvent => ({
      ...base(id),
      type: "message.updated",
      payload: {
        id: MessageId.make("message:reactor-stream"),
        threadId: thread.id,
        runId: null,
        nodeId: null,
        role: "assistant",
        text: id,
        attachments: [],
        streaming: true,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    });
    const nodeId = NodeId.make("node:reactor-stream");
    const node = (id: string): OrchestrationV2DomainEvent => ({
      ...base(id),
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId: thread.id,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    const tool = (id: string): OrchestrationV2DomainEvent => ({
      ...base(id),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make("tool:reactor-stream"),
        threadId: thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: id,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "echo",
      },
    });
    const renamed = (id: string): OrchestrationV2DomainEvent => ({
      ...base(id),
      type: "thread.metadata-updated",
      payload: { ...thread, title: id },
    });
    const [created] = yield* sink.write({
      events: [{ ...base("created"), type: "thread.created", payload: thread }],
    });
    const afterSequence = created!.sequence;
    // A replay page holding only streaming progress must not end the catch-up.
    const history = [
      ...(yield* sink.write({
        events: Array.from({ length: 300 }, (_, index) =>
          index % 2 === 0 ? message(`history:${index}`) : node(`history:${index}`),
        ),
      })),
      ...(yield* sink.write({ events: [tool("history:tool"), renamed("history:renamed")] })),
    ];
    const readTypes = {
      withTurnItems: new Set(["turn-item.updated", "thread.metadata-updated"]),
      lifecycle: new Set(["thread.metadata-updated"]),
    };
    const reads = (reactor: EventSink.ReactorEventStream, events: typeof history) =>
      events
        .filter((stored) => readTypes[reactor].has(stored.event.type))
        .map((stored) => stored.sequence);
    // Drain each replay before writing so every live event arrives through the subscription.
    const readers = {
      withTurnItems: yield* Stream.toPull(sink.stream({ afterSequence, reactor: "withTurnItems" })),
      lifecycle: yield* Stream.toPull(sink.stream({ afterSequence, reactor: "lifecycle" })),
    };
    const take = Effect.fnUntraced(function* (
      reactor: EventSink.ReactorEventStream,
      count: number,
    ) {
      const sequences: Array<number> = [];
      while (sequences.length < count) {
        sequences.push(...(yield* readers[reactor]).map((stored) => stored.sequence));
      }
      return sequences;
    });
    for (const reactor of ["withTurnItems", "lifecycle"] as const) {
      const expected = reads(reactor, history);
      assert.deepEqual(yield* take(reactor, expected.length), expected);
    }
    // The trailing singletons check a skipped one-event batch is not delivered.
    const live = [];
    for (const events of [
      [message("live:message"), tool("live:tool"), node("live:node"), renamed("live:renamed")],
      [message("live:singleton")],
      [renamed("live:last")],
    ]) {
      live.push(...(yield* sink.write({ events })));
    }
    for (const reactor of ["withTurnItems", "lifecycle"] as const) {
      const expected = reads(reactor, live);
      assert.deepEqual(yield* take(reactor, expected.length), expected);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
