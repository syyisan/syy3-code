import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";

const BUCKETS = "orchestration_v2_projection_turn_item_ordinal_buckets";
const layer = NodeSqliteClient.layer({ filename: ":memory:" });

const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_master ORDER BY type, name
  `;
});

const items = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT rowid, * FROM orchestration_v2_projection_turn_items ORDER BY rowid`;
});

const upsertItem = (id: string, threadId: string, ordinal: number, status = "completed") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${id}, ${threadId}, NULL, ${ordinal}, 'dynamic_tool', ${status},
        '2026-01-01T00:00:00.000Z', '{}'
      )
      ON CONFLICT(turn_item_id) DO UPDATE SET
        thread_id = excluded.thread_id, ordinal = excluded.ordinal, status = excluded.status
    `;
  });

/** Both levels must hold what a count of the items by bucket gives, and no empty bucket. */
const assertExact = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const expected = yield* sql`
    SELECT thread_id, 1 AS level, ordinal >> 26 AS bucket, COUNT(*) AS item_count
    FROM orchestration_v2_projection_turn_items GROUP BY thread_id, ordinal >> 26
    UNION ALL
    SELECT thread_id, 2, ordinal >> 10, COUNT(*)
    FROM orchestration_v2_projection_turn_items GROUP BY thread_id, ordinal >> 10
    ORDER BY 1, 2, 3
  `;
  assert.deepEqual(
    yield* sql.unsafe(`SELECT * FROM ${BUCKETS} ORDER BY thread_id, level, bucket`),
    expected,
  );
});

const EDGES = [
  -67_108_865, -67_108_864, -1025, -1024, -1, 0, 1023, 1024, 1_000_001, 67_108_863, 67_108_864,
  3_462_000_027, 3_466_000_051,
];

/** A database as the build before this migration left it. */
const oldDatabase = Effect.gen(function* () {
  yield* runMigrations({ toMigrationInclusive: 192 });
  for (const [index, ordinal] of EDGES.entries())
    yield* upsertItem(`item:${index}`, "thread:1", ordinal);
  yield* upsertItem("item:tie", "thread:1", 1024);
  yield* upsertItem("item:other", "thread:2", 2_000_001);
});

describe("193_TimelineHistoryReadIndexes", () => {
  it.effect("counts the rows of an existing database once, and leaves them as they are", () =>
    Effect.gen(function* () {
      yield* oldDatabase;
      const before = yield* items;
      assert.isTrue(yield* hasPendingMigrations());
      yield* runMigrations();
      assert.deepEqual(yield* items, before);
      yield* assertExact;

      const first = yield* schema;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepEqual(yield* runMigrations(), []);
      assert.deepEqual(yield* schema, first);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the counts exact as items are added, moved and deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      yield* runMigrations();
      yield* upsertItem("item:new", "thread:1", 1024);
      yield* upsertItem("item:new-thread", "thread:3", 5);
      yield* assertExact;
      yield* upsertItem("item:0", "thread:1", EDGES[0]!, "running");
      yield* upsertItem("item:5", "thread:1", 3_462_000_028);
      yield* upsertItem("item:6", "thread:2", 67_108_864);
      yield* assertExact;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:tie'`;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = 'thread:2'`;
      yield* assertExact;
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts over from an unchanged database when a run stops partway", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      const before = yield* schema;
      // The last statement of the migration fails, after the counts and triggers are in place.
      yield* sql`CREATE TABLE orchestration_v2_projection_nodes_root_idx(blocks_the_index)`;
      assert.equal((yield* Effect.exit(runMigrations()))._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`, [
        { id: 192 },
      ]);
      yield* sql`DROP TABLE orchestration_v2_projection_nodes_root_idx`;
      assert.deepEqual(yield* schema, before);
      yield* upsertItem("item:between", "thread:1", 7);

      yield* runMigrations();
      assert.isFalse(yield* hasPendingMigrations());
      yield* assertExact;
    }).pipe(Effect.provide(layer)),
  );

  it.effect("counts again in a database that already has upstream's table and indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      yield* runMigrations();
      const upstream = yield* schema;
      // An earlier build of this fork adopted the database, and did not know this migration.
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 193`;
      yield* sql.unsafe(`UPDATE ${BUCKETS} SET item_count = item_count + 3`);
      yield* runMigrations();
      assert.deepEqual(yield* schema, upstream);
      yield* assertExact;
      yield* upsertItem("item:new", "thread:1", 1024);
      yield* assertExact;
    }).pipe(Effect.provide(layer)),
  );
});
