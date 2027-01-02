import { assert, it } from "@effect/vitest";
import {
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position across reservations before it is saved", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("places a run-start item ahead of the run's items, then appends once taken", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-start");
    const allocate = (id: string, placement?: "run_start") =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:2"),
        runOrdinal: 2,
        ...(placement === undefined ? {} : { placement }),
      });
    const message = yield* allocate("item:message");
    const recovery = yield* allocate("item:recovery", "run_start");
    assert.isBelow(recovery, message);
    assert.isAbove(recovery, 1_999_999);
    assert.equal(yield* allocate("item:retry-recovery", "run_start"), message + 1);
    assert.equal(yield* allocate("item:reply"), message + 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("places a request with no run after the newest run that left the queue", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:background-approval");
    for (const [ordinal, status] of [
      [1, "completed"],
      [2, "running"],
      [3, "queued"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, status, provider, requested_at, payload_json
        ) VALUES (
          ${`run:${ordinal}`}, ${threadId}, ${ordinal}, ${status}, 'claudeAgent',
          '2026-01-01T00:00:00.000Z', '{}'
        )
      `;
    }
    const message = yield* positions.allocate({
      threadId,
      turnItemId: TurnItemId.make("item:message"),
      runId: RunId.make("run:2"),
    });
    const request = {
      id: TurnItemId.make("item:approval"),
      threadId,
      runId: null,
      nodeId: NodeId.make("node:approval"),
      type: "approval_request",
      status: "waiting",
      ordinal: 1,
    } as OrchestrationV2TurnItem;
    const placed = yield* positions.normalize(request);
    assert.equal(placed.ordinal, message + 1);
    // Answering it later leaves it where it was asked.
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE ordinal = 3`;
    assert.equal(
      (yield* positions.normalize({ ...placed, status: "completed" })).ordinal,
      placed.ordinal,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("treats the ordinals of stored items without a position as taken", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:stored-items");
    const store = (id: string, ordinal: number) =>
      sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'feedback_request', 'completed',
          '2026-01-01T00:00:00.000Z', '{}')`;
    const allocate = (
      id: string,
      runOrdinal: number,
      options: { readonly placement?: "run_start"; readonly moveToEnd?: boolean } = {},
    ) =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make(`run:${runOrdinal}`),
        runOrdinal,
        ...options,
      });
    yield* store("stored:1", 1_000_001);
    yield* store("stored:3", 3_000_000);
    // Another run's items do not count.
    assert.equal(yield* allocate("item:other-run", 2), 2_000_001);
    assert.equal(yield* allocate("item:first", 1), 1_000_002);
    assert.equal(yield* allocate("item:run-start", 3, { placement: "run_start" }), 3_000_001);

    // Rows saved after the range was first read are reported by the writer.
    yield* store("stored:1:later", 1_000_005);
    positions.persisted({
      id: "stored:1:later",
      threadId,
      ordinal: 1_000_005,
    } as OrchestrationV2TurnItem);
    assert.equal(yield* allocate("item:first", 1), 1_000_002);
    assert.equal(yield* allocate("item:first", 1, { moveToEnd: true }), 1_000_006);
    // The item's own stored row does not push it further.
    yield* store("item:first", 1_000_006);
    positions.persisted({
      id: "item:first",
      threadId,
      ordinal: 1_000_006,
    } as OrchestrationV2TurnItem);
    assert.equal(yield* allocate("item:first", 1, { moveToEnd: true }), 1_000_006);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not allocate into the next run when the range's last ordinal is taken", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:full-range");
    const store = (id: string, ordinal: number) =>
      sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'feedback_request', 'completed',
          '2026-01-01T00:00:00.000Z', '{}')`;
    const allocate = (id: string, options: { readonly moveToEnd?: boolean } = {}) =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:1"),
        runOrdinal: 1,
        ...options,
      });
    yield* store("stored:last", 1_999_999);
    yield* store("stored:next-run", 2_000_000);
    assert.equal(yield* allocate("item:first"), 1_000_001);
    assert.equal(yield* allocate("item:second"), 1_000_002);
    assert.equal(yield* allocate("item:first", { moveToEnd: true }), 1_000_003);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("fills an earlier gap when nothing is free above the run's latest item", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:full-top");
    const store = (id: string, ordinal: number) =>
      sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'feedback_request', 'completed',
          '2026-01-01T00:00:00.000Z', '{}')`;
    const allocate = (id: string) =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:1"),
        runOrdinal: 1,
      });
    yield* store("stored:high", 1_999_997);
    assert.equal(yield* allocate("item:high"), 1_999_998);
    yield* store("stored:last", 1_999_999);
    positions.persisted({
      id: "stored:last",
      threadId,
      ordinal: 1_999_999,
    } as OrchestrationV2TurnItem);
    assert.equal(yield* allocate("item:after-high"), 1_000_001);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the only item of a run in place when it moves to the end", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:only-item"),
      turnItemId: TurnItemId.make("item:only"),
      runId: RunId.make("run:1"),
      runOrdinal: 1,
    };
    assert.equal(yield* positions.allocate({ ...input, placement: "run_start" }), 1_000_000);
    assert.equal(yield* positions.allocate({ ...input, moveToEnd: true }), 1_000_000);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not move an item back when nothing is free after the range's last item", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:full-tail");
    const allocate = (id: string, options: { readonly moveToEnd?: boolean } = {}) =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:1"),
        runOrdinal: 1,
        ...options,
      });
    const store = (id: string, ordinal: number, type = "reasoning") =>
      sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, ${type}, 'completed',
          '2026-01-01T00:00:00.000Z', '{}')`;
    yield* store("item:earlier", 1_000_003);
    yield* store("item:moving", 1_000_005);
    yield* store("stored:last", 1_999_999, "feedback_request");
    assert.equal(yield* allocate("item:moving", { moveToEnd: true }), 1_000_005);
    // A later item we know still moves it past that item.
    yield* store("item:later", 1_000_008);
    positions.persisted({
      id: "item:later",
      threadId,
      ordinal: 1_000_008,
    } as OrchestrationV2TurnItem);
    assert.equal(yield* allocate("item:moving", { moveToEnd: true }), 1_000_009);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("fails instead of reusing an ordinal when the run's range is full", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:no-room");
    const allocate = (id: string) =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:1"),
        runOrdinal: 1,
      });
    // Run 1 owns 4..7; only `run_start` takes the first slot.
    assert.equal(yield* allocate("item:1"), 5);
    assert.equal(yield* allocate("item:2"), 6);
    assert.equal(yield* allocate("item:3"), 7);
    const error = yield* Effect.flip(allocate("item:4"));
    assert.equal(error._tag, "TurnItemPositionStoreError");
    assert.equal(error.turnItemId, "item:4");
  }).pipe(
    Effect.provide(layerTest.pipe(Layer.provide(Layer.succeed(TurnItemPositionStore.RunWidth, 4)))),
  ),
);

it.effect("does not reuse a rolled-back first slot claimed by another item", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:rollback"),
      turnItemId: TurnItemId.make("item:retry"),
      runId: null,
      placement: "run_start" as const,
    };
    const undo: Array<() => void> = [];
    assert.equal(
      yield* positions
        .allocate(input)
        .pipe(Effect.provideService(TurnItemPositionStore.Undo, undo)),
      0,
    );
    const claim = yield* positions.prepare(input);
    for (const revert of undo.reverse()) revert();
    assert.equal(
      yield* positions.allocate({ ...input, turnItemId: TurnItemId.make("item:other") }),
      0,
    );
    assert.equal(claim(), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
