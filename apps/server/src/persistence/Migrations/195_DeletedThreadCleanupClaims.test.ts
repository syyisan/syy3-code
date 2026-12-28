import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const at = "2026-01-01T00:00:00.000Z";

const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name = 'orchestration_v2_effect_outbox' ORDER BY type, name
  `;
});

const jobs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<Record<string, unknown>>`
    SELECT * FROM orchestration_v2_effect_outbox ORDER BY rowid
  `;
});

const marked = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly effect_id: string }>`
    SELECT effect_id FROM orchestration_v2_effect_outbox
    WHERE deleted_thread_cleanup = 1 ORDER BY rowid
  `;
  return rows.map((row) => row.effect_id);
});

/** The queue as the build before this migration left it. */
const oldDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 194 });
  for (const [thread, type, status] of [
    ["deleted", "provider-session.detach", "pending"],
    ["deleted", "scheduled-tasks.cleanup", "succeeded"],
    ["deleted", "terminal.cleanup", "running"],
    ["deleted", "preview.cleanup", "pending"],
    ["deleted", "attachment.cleanup", "pending"],
    ["deleted", "thread-content.purge", "pending"],
    ["purging", "thread-content.purge", "running"],
    ["purged", "thread-content.purge", "succeeded"],
    ["purged", "terminal.cleanup", "pending"],
    ["archived", "terminal.cleanup", "pending"],
  ] as const) {
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        ${`${thread}:${type}`}, ${`command:${thread}`}, ${`thread:${thread}`}, ${type},
        ${`{"type":"${type}"}`}, ${status}, ${at}, ${at}, ${at}
      )
    `;
  }
});

const DELETION_CLEANUP = [
  "deleted:terminal.cleanup",
  "deleted:preview.cleanup",
  "deleted:attachment.cleanup",
  "deleted:thread-content.purge",
  "purging:thread-content.purge",
];

it.effect("marks the waiting cleanup of deleted threads, and changes no other job", () =>
  Effect.gen(function* () {
    yield* oldDatabase;
    const before = yield* jobs;
    assert.isTrue(yield* hasPendingMigrations());
    yield* runMigrations();
    assert.isFalse(yield* hasPendingMigrations());
    assert.deepEqual(yield* marked, DELETION_CLEANUP);
    assert.deepEqual(
      (yield* jobs).map(({ deleted_thread_cleanup: _, ...job }) => job),
      before,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves a new database and an existing one with the same table", () =>
  Effect.gen(function* () {
    const fresh = yield* runMigrations().pipe(Effect.andThen(schema), Effect.provide(layer));
    yield* oldDatabase;
    yield* runMigrations();
    assert.deepEqual(yield* schema, fresh);
    assert.include(
      fresh.map((entry) => entry.name),
      "orchestration_v2_effect_outbox_claim_live_idx",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("runs again without its row, and starts over when a run stops partway", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* oldDatabase;
    const before = yield* schema;
    // The last statement of the migration fails, after the column and the marks are in place.
    yield* sql`CREATE TABLE orchestration_v2_effect_outbox_claim_live_idx(blocks_the_index)`;
    assert.equal((yield* Effect.exit(runMigrations()))._tag, "Failure");
    yield* sql`DROP TABLE orchestration_v2_effect_outbox_claim_live_idx`;
    assert.deepEqual(yield* schema, before);

    yield* runMigrations();
    const after = yield* schema;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 195`;
    yield* runMigrations();
    assert.deepEqual(yield* schema, after);
    assert.deepEqual(yield* marked, DELETION_CLEANUP);
  }).pipe(Effect.provide(layer)),
);
