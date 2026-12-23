import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";

const messages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT name, message_id FROM workflow_steps`;
});

it.effect("adds the step's message to an existing database, and runs again without its row", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 190 });
    yield* sql`
      INSERT INTO workflow_runs
        (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at)
      VALUES ('run', 'demo', 1, 'demo:1', 'key', 'Demo', 'running', '2026-01-01', '2026-01-01')
    `;
    yield* sql`
      INSERT INTO workflow_steps (run_id, name, kind, status, attempts, started_at)
      VALUES ('run', 'write', 'agent', 'running', 1, '2026-01-01')
    `;
    assert.isTrue(yield* hasPendingMigrations());
    yield* runMigrations();
    assert.deepEqual(yield* messages, [{ name: "write", message_id: null }]);

    yield* sql`UPDATE workflow_steps SET message_id = 'message:step'`;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 191`;
    yield* runMigrations();
    assert.deepEqual(yield* messages, [{ name: "write", message_id: "message:step" }]);
    assert.isFalse(yield* hasPendingMigrations());
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
