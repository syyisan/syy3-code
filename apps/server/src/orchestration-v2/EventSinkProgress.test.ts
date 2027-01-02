import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isReplayGap } from "./RecentEvents.ts";

const layerStores = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      OrchestrationEventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);
const layer = layerStores.pipe(Layer.provideMerge(Sqlite.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("thread:progress");
const runId = RunId.make("run:progress");
const rootNodeId = NodeId.make("root:progress");
const attemptId = RunAttemptId.make("attempt:progress");

const messageUpdated = (
  id: string,
  payload: OrchestrationV2ConversationMessage,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "message.updated",
  threadId: payload.threadId,
  ...(payload.runId === null ? {} : { runId: payload.runId }),
  occurredAt: payload.updatedAt,
  payload,
});
const itemUpdated = (id: string, payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "turn-item.updated",
  threadId: payload.threadId,
  ...(payload.runId === null ? {} : { runId: payload.runId }),
  occurredAt: payload.updatedAt,
  payload,
});
const nodeUpdated = (
  id: string,
  payload: OrchestrationV2ExecutionNode,
  occurredAt: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "node.updated",
  threadId: payload.threadId,
  ...(payload.runId === null ? {} : { runId: payload.runId }),
  nodeId: payload.id,
  occurredAt,
  payload,
});
const runUpdated = (
  id: string,
  payload: OrchestrationV2Run,
  occurredAt: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "run.updated",
  threadId: payload.threadId,
  runId: payload.id,
  occurredAt,
  payload,
});

const progressFixture = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:progress"),
    title: "Progress",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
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
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make("message:prompt"),
    rootNodeId,
    activeAttemptId: attemptId,
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    contextHandoffId: null,
    checkpointId: null,
  };
  const created = yield* sink.write({
    events: [
      {
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: thread,
      },
      { ...runUpdated("run", run, now), type: "run.created" } as OrchestrationV2DomainEvent,
      {
        id: EventId.make("attempt"),
        threadId,
        runId,
        nodeId: rootNodeId,
        type: "run-attempt.created",
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          rootNodeId,
          attemptOrdinal: 1,
          providerInstanceId,
          providerThreadId: ProviderThreadId.make("provider-thread:progress"),
          providerTurnId: null,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
  const node: OrchestrationV2ExecutionNode = {
    id: NodeId.make("node:progress"),
    threadId,
    runId,
    parentNodeId: rootNodeId,
    rootNodeId,
    kind: "tool_call",
    status: "running",
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item:progress"),
    type: "dynamic_tool",
    threadId,
    runId,
    nodeId: node.id,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running",
    title: "Tool",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    toolName: "tool",
    input: {},
  };
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: MessageId.make("message:progress"),
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "message text",
    attachments: [],
    streaming: true,
    createdAt: now,
    updatedAt: now,
  };
  const saved = sql<{ readonly text: string }>`
    SELECT json_extract(payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages WHERE message_id = ${message.id}
  `.pipe(Effect.map((rows) => rows[0]?.text));
  const loggedEventIds = sql<{ readonly event_id: string }>`
    SELECT event_id FROM orchestration_events ORDER BY sequence
  `.pipe(Effect.map((rows) => rows.map((row) => row.event_id)));
  const reject = (statement: string) => sql`
    CREATE TRIGGER reject_message BEFORE INSERT ON orchestration_v2_projection_messages
    BEGIN SELECT ${sql.literal(statement)}; END
  `;
  return {
    sink,
    sql,
    projections,
    now,
    run,
    node,
    item,
    message,
    saved,
    loggedEventIds,
    reject,
    head: created.at(-1)!.sequence,
  };
});

it.effect("publishes progress in order at once and keeps it live across a rollback", () =>
  Effect.gen(function* () {
    const { sink, projections, node, item, message, saved, loggedEventIds, now, run, head } =
      yield* progressFixture;
    const live = yield* sink
      .stream({ threadId, afterSequence: head })
      .pipe(Stream.take(5), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
    const written = yield* sink.write({
      events: [
        nodeUpdated("node", node, now),
        itemUpdated("item", item),
        messageUpdated("first", message),
        messageUpdated("next", { ...message, text: "next" }),
      ],
    });
    assert.deepEqual(
      written.map((stored) => stored.sequence),
      [head + 1, head + 2, head + 3, head + 4],
    );
    // Nothing is on disk yet, but every reader sees it.
    assert.isUndefined(yield* saved);
    assert.equal(
      (yield* projections.getMessagesById(threadId, [message.id])).get(message.id)?.text,
      "next",
    );
    assert.equal(
      (yield* projections.getTurnItem({ threadId, itemId: item.id }))?.ordinal,
      1_000_001,
    );
    const shell = yield* projections.getShellSnapshot();
    assert.equal(shell.snapshotSequence, head + 4);
    assert.equal(shell.threads[0]?.visibleItemCount, 1);
    assert.isUndefined(yield* saved);

    yield* Effect.flip(
      sink.withProviderBatch(
        Effect.gen(function* () {
          assert.equal(yield* saved, "next");
          yield* sink.write({
            events: [messageUpdated("cancel", { ...message, text: "cancel" })],
          });
          return yield* Effect.fail("rollback");
        }),
      ),
    );
    assert.isUndefined(yield* saved);
    const snapshot = yield* projections.getThreadSnapshot(threadId);
    assert.equal(snapshot.snapshotSequence, head + 4);
    assert.equal(snapshot.projection.messages[0]?.text, "next");
    assert.equal(snapshot.projection.nodes.find(({ id }) => id === node.id)?.status, "running");
    assert.equal(yield* saved, "next");

    const [ended] = yield* sink.write({
      events: [runUpdated("end", { ...run, status: "completed", completedAt: now }, now)],
    });
    assert.equal(ended?.sequence, head + 5);
    assert.deepEqual(
      (yield* Fiber.join(live)).map((stored) => stored.event.id as string),
      ["node", "item", "first", "next", "end"],
    );
    // Progress reaches the projections only, never the event log.
    assert.deepEqual(yield* loggedEventIds, ["thread", "run", "attempt", "end"]);
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
);

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "a run that ends as %s saves its last progress in the same commit",
  (status) =>
    Effect.gen(function* () {
      const { sink, sql, run, item, message, saved, now } = yield* progressFixture;
      yield* sink.write({
        events: [
          itemUpdated("item", item),
          messageUpdated("first", message),
          messageUpdated("last", { ...message, text: "last words" }),
        ],
      });
      assert.isUndefined(yield* saved);
      const ended = runUpdated("end", { ...run, status, completedAt: now }, now);
      if (status === "interrupted") {
        const receipt = yield* sink.commitCommand({
          commandId: CommandId.make("stop"),
          threadId,
          commandType: "thread.stop",
          acceptedAt: now,
          effects: [],
          events: [ended],
        });
        assert.isTrue(receipt.committed);
      } else {
        const result = yield* sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running",
          events: [ended],
        });
        assert.isTrue(result.committed);
      }
      assert.equal(yield* saved, "last words");
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`,
        1,
      );
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect("another thread's commit leaves a thread's progress pending", () =>
  Effect.gen(function* () {
    const { sink, projections, message, saved, now } = yield* progressFixture;
    yield* sink.write({ events: [messageUpdated("first", message)] });
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    const other = ThreadId.make("thread:other");
    yield* sink.write({
      events: [
        {
          id: EventId.make("other"),
          type: "thread.created",
          threadId: other,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, id: other, lineage: { ...thread.lineage, rootThreadId: other } },
        },
      ],
    });
    assert.isUndefined(yield* saved);
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect("saves the newest update on the shared ten second timer", () =>
  Effect.gen(function* () {
    const { sink, projections, message, saved } = yield* progressFixture;
    yield* sink.write({ events: [messageUpdated("first", message)] });
    yield* TestClock.adjust("9 seconds");
    const cancelled = yield* projections.getThreadSnapshot(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, () => Effect.interrupt),
      Effect.exit,
    );
    assert.isTrue(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause));
    yield* sink.write({ events: [messageUpdated("second", { ...message, text: "second" })] });
    assert.isUndefined(yield* saved);
    yield* TestClock.adjust("1 second");
    assert.equal(yield* saved, "second");
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each(["RAISE(ABORT,'bad progress')", "json_extract('malformed', '$.key')"])(
  "a rejected progress row fails ingestion but not Stop or the other rows (%s)",
  (refuse) =>
    Effect.gen(function* () {
      const { sink, projections, now, run, item, message, saved, reject } = yield* progressFixture;
      yield* reject(refuse);
      const published = yield* Deferred.make<void>();
      const ingest = yield* sink
        .consumeProviderEvents(
          Stream.make({ type: "update" }),
          () =>
            sink
              .write({ events: [messageUpdated("bad", message), itemUpdated("good", item)] })
              .pipe(Effect.andThen(Deferred.succeed(published, undefined)), Effect.asVoid),
          Effect.never,
          run.id,
        )
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(published);
      const pull = yield* Stream.toPull(sink.stream({ threadId, bounded: true }));
      yield* pull;
      const resuming = sink.stream({
        threadId,
        bounded: true,
        afterSequence: yield* sink.latestSequence({ threadId }),
      });
      const receipt = yield* sink.commitCommand({
        commandId: CommandId.make("stop"),
        threadId,
        commandType: "thread.stop",
        acceptedAt: now,
        effects: [],
        events: [runUpdated("stop", { ...run, status: "interrupted", completedAt: now }, now)],
      });
      assert.isTrue(receipt.committed);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(ingest)));
      // A client that holds the refused row must reload instead of resuming after it.
      const handoff = yield* resuming.pipe(Stream.runHead, Effect.exit);
      assert.isTrue(Exit.isFailure(handoff) && isReplayGap(Cause.squash(handoff.cause)));
      const exit = yield* Effect.exit(Effect.forever(pull));
      assert.isTrue(Exit.isFailure(exit) && isReplayGap(Cause.squash(exit.cause)));
      assert.isUndefined(yield* saved);
      assert.equal(
        (yield* projections.getThreadSnapshot(threadId)).projection.turnItems[0]?.id,
        item.id,
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
);

it.effect("a terminal waits for a concurrent save to report a rejected row", () =>
  Effect.gen(function* () {
    const { sink, sql, run, projections, message, now, reject } = yield* progressFixture;
    yield* reject("RAISE(ABORT,'bad progress')");
    yield* sink.write({ events: [messageUpdated("bad", message)] });
    const committed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const afterCommit = sql.afterCommit;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(sql, "afterCommit")
          .mockImplementationOnce(<R>(callback: Effect.Effect<void, never, R>) =>
            afterCommit(
              Deferred.succeed(committed, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(callback),
              ),
            ),
          ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const reader = yield* projections.getThreadSnapshot(threadId).pipe(Effect.forkScoped);
    yield* Deferred.await(committed);
    const terminal = yield* sink
      .consumeProviderEvents(
        Stream.make({ type: "terminal" }),
        () =>
          sink
            .writeIfRunCurrent({
              threadId,
              runId,
              activeAttemptId: attemptId,
              expectedStatus: "running",
              events: [
                runUpdated("finish", { ...run, status: "completed", completedAt: now }, now),
              ],
            })
            .pipe(Effect.asVoid),
        Effect.succeed(true),
        run.id,
      )
      .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(reader);
    assert.isTrue(Exit.isFailure(yield* Fiber.join(terminal)));
    assert.equal(
      (yield* projections.getThreadSnapshot(threadId)).projection.runs[0]?.status,
      "running",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
);

it.effect("replays recent progress but requires a snapshot after it left memory", () =>
  Effect.gen(function* () {
    const { sink, message, head } = yield* progressFixture;
    const written = yield* sink.write({
      events: Array.from({ length: 257 }, (_, index) =>
        messageUpdated(`message:${index}`, { ...message, text: String(index) }),
      ),
    });
    const read = (afterSequence: number) =>
      sink
        .stream({
          threadId,
          afterSequence,
          throughSequence: written.at(-1)!.sequence,
          bounded: true,
        })
        .pipe(Stream.runCollect);
    const evicted = yield* Effect.exit(read(head));
    assert.isTrue(Exit.isFailure(evicted) && isReplayGap(Cause.squash(evicted.cause)));
    assert.deepEqual(
      (yield* read(written[128]!.sequence)).map((stored) => stored.sequence),
      written.slice(129).map((stored) => stored.sequence),
    );
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

const layerOnDisk = (filename: string) =>
  Layer.fresh(layerStores.pipe(Layer.provideMerge(Sqlite.layerFromPath(filename))));

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-progress-" });
  return (yield* Path.Path).join(directory, "statev2.sqlite");
});

it.effect("a shutdown saves pending progress and the next start numbers events above it", () =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const { message, sequence } = yield* Effect.gen(function* () {
      const { sink, message, saved } = yield* progressFixture;
      const [written] = yield* sink.write({ events: [messageUpdated("pending", message)] });
      assert.isUndefined(yield* saved);
      return { message, sequence: written!.sequence };
    }).pipe(Effect.provide(layerOnDisk(filename)), Effect.scoped);
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal(store.recent.startedAfter, sequence);
      const snapshot = yield* projections.getThreadSnapshot(threadId);
      assert.equal(snapshot.snapshotSequence, sequence);
      assert.equal(snapshot.projection.messages[0]?.text, message.text);
      const [next] = yield* sink.write({ events: [messageUpdated("next", message)] });
      assert.equal(next?.sequence, sequence + 1);
    }).pipe(Effect.provide(layerOnDisk(filename)), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a crash loses only the progress since the last save", () =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const crashed = `${filename}.crashed`;
    const { lost, logId } = yield* Effect.gen(function* () {
      const { sink, sql, projections, message } = yield* progressFixture;
      yield* sink.write({ events: [messageUpdated("saved", { ...message, text: "saved" })] });
      yield* projections.getThreadSnapshot(threadId);
      const [lost] = yield* sink.write({
        events: [messageUpdated("lost", { ...message, text: "lost" })],
      });
      // What a killed process would leave on disk.
      yield* sql`VACUUM INTO ${crashed}`;
      return {
        lost: lost!.sequence,
        logId: (yield* OrchestrationEventStore.OrchestrationEventStore).eventLogId,
      };
    }).pipe(Effect.provide(layerOnDisk(filename)), Effect.scoped);
    yield* Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const snapshot = yield* projections.getThreadSnapshot(threadId);
      assert.equal(snapshot.projection.messages[0]?.text, "saved");
      assert.equal(snapshot.projection.runs[0]?.status, "running");
      assert.equal(snapshot.snapshotSequence, lost - 1);
      // The lost update's number is used again, so a client that saw it may not resume from it.
      assert.isFalse(store.holdsCursor({ eventLogId: logId, sequence: lost }));
      assert.isTrue(store.holdsCursor({ eventLogId: logId, sequence: lost - 1 }));
    }).pipe(Effect.provide(layerOnDisk(crashed)), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
