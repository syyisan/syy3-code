import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const origins = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT task_id, created_from_json FROM scheduled_tasks`;
});

it.effect("adds an empty origin to a saved task, and runs again without its row", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 193 });
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count
      ) VALUES (
        'task:saved', 'Saved', 'Check', 1, '{"type":"interval","everyMs":60000}', 'project:1',
        '{"type":"root"}', '{}', 'full-access', 'default', 'agent', 'mcp',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'never', 0
      )
    `;
    yield* runMigrations();
    assert.deepStrictEqual(yield* origins, [{ task_id: "task:saved", created_from_json: null }]);

    const created_from_json = '{"threadId":"thread:scheduler"}';
    yield* sql`UPDATE scheduled_tasks SET created_from_json = ${created_from_json}`;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 194`;
    yield* runMigrations();
    assert.deepStrictEqual(yield* origins, [{ task_id: "task:saved", created_from_json }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
