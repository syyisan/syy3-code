import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";
import ScheduledTaskSendMode from "./190_ScheduledTaskSendMode.ts";

const columns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly value: string }>`
    SELECT name, dflt_value AS value FROM pragma_table_info('scheduled_tasks')
    WHERE name IN ('send_mode', 'last_run_queued') ORDER BY name
  `;
});
const expected = [
  { name: "last_run_queued", value: "0" },
  { name: "send_mode", value: "'queue'" },
];

it.effect("adds the send mode to a saved task, which keeps queueing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 181 });
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count
      ) VALUES (
        'task:saved', 'Saved', 'Check', 1, '{"type":"interval","everyMs":60000}', 'project:1',
        '{"type":"root"}', '{}', 'full-access', 'default', 'user', 'web',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'never', 0
      )
    `;
    yield* runMigrations();
    assert.deepStrictEqual(yield* columns, expected);
    assert.deepStrictEqual(yield* sql`SELECT send_mode, last_run_queued FROM scheduled_tasks`, [
      { send_mode: "queue", last_run_queued: 0 },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("leaves the columns and values of a database upstream wrote", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      send_mode TEXT NOT NULL DEFAULT 'queue',
      last_run_queued INTEGER NOT NULL DEFAULT 0
    )`;
    yield* sql`INSERT INTO scheduled_tasks (task_id, send_mode) VALUES ('task:1', 'auto')`;
    yield* ScheduledTaskSendMode;
    assert.deepStrictEqual(yield* columns, expected);
    assert.deepStrictEqual(yield* sql`SELECT send_mode FROM scheduled_tasks`, [
      { send_mode: "auto" },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
