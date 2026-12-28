import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";
import Migration192 from "./192_TurnItemFoldPlanningIndexes.ts";

const INDEX = "orchestration_v2_projection_turn_items_fold_run_idx";
const layer = NodeSqliteClient.layer({ filename: ":memory:" });

const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_master ORDER BY type, name
  `;
});
const indexes = Effect.map(schema, (rows) => rows.filter((row) => row.name === INDEX));

const items = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT rowid, * FROM orchestration_v2_projection_turn_items ORDER BY rowid`;
});

/** A database as the build before this migration left it. */
const oldDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 191 });
  for (const [id, runId, ordinal, inline] of [
    ["item:late", "run:1", 2, 0],
    ["item:early", "run:1", 1, 1],
    ["item:imported", null, 3, 0],
  ] as const) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json,
        inline_work_output
      ) VALUES (
        ${id}, 'thread:1', ${runId}, ${ordinal}, 'dynamic_tool', 'completed',
        '2026-01-01T00:00:00.000Z', '{}', ${inline}
      )
    `;
  }
  assert.lengthOf(yield* indexes, 0);
});

describe("192_TurnItemFoldPlanningIndexes", () => {
  it.effect("indexes the rows of an existing database once, and leaves them as they are", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      const before = yield* items;
      assert.isTrue(yield* hasPendingMigrations());

      yield* runMigrations();
      assert.deepEqual(yield* items, before);
      assert.deepEqual(
        yield* sql.unsafe(`
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items INDEXED BY ${INDEX}
          WHERE run_id = 'run:1' AND inline_work_output >= 0 ORDER BY ordinal
        `),
        [{ turn_item_id: "item:early" }, { turn_item_id: "item:late" }],
      );

      const first = yield* schema;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepEqual(yield* runMigrations(), []);
      assert.deepEqual(yield* schema, first);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts over from an unchanged database when a run stops partway", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      const before = yield* schema;
      yield* sql.unsafe(`CREATE TABLE ${INDEX}(blocks_the_index)`);
      assert.equal((yield* Effect.exit(runMigrations()))._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`, [
        { id: 191 },
      ]);
      yield* sql.unsafe(`DROP TABLE ${INDEX}`);
      assert.deepEqual(yield* schema, before);
      assert.isTrue(yield* hasPendingMigrations());

      yield* runMigrations();
      assert.lengthOf(yield* indexes, 1);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the index of a database upstream wrote", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* oldDatabase;
      // Upstream first shipped a wider index under this name.
      yield* sql.unsafe(`
        CREATE INDEX ${INDEX} ON orchestration_v2_projection_turn_items(
          run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
          inline_work_output, json_extract(payload_json, '$.toolName')
        ) WHERE inline_work_output >= 0
      `);
      const existing = yield* indexes;
      yield* Migration192;
      assert.deepEqual(yield* indexes, existing);
    }).pipe(Effect.provide(layer)),
  );
});
