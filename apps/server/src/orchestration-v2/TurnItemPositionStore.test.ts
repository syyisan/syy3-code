import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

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

    yield* store("stored:1:later", 1_000_005);
    assert.equal(yield* allocate("item:first", 1), 1_000_002);
    assert.equal(yield* allocate("item:first", 1, { moveToEnd: true }), 1_000_006);
    // The item's own stored row does not push it further.
    yield* store("item:first", 1_000_006);
    assert.equal(yield* allocate("item:first", 1, { moveToEnd: true }), 1_000_006);
  }).pipe(Effect.provide(layerTest)),
);
