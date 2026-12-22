import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration169 from "./169_WebhookTaskDueIndex.ts";

const INDEX = "idx_webhook_pending_task_due";

const insertPending = (
  sql: SqlClient.SqlClient,
  id: string,
  taskId: string,
  dueAt: number,
  state: string,
) => sql`
  INSERT INTO scheduled_task_webhook_pending (
    delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json, state
  ) VALUES (${id}, ${taskId}, ${id}, ${dueAt}, '{}', '{}', '[]', ${state})
`;

const insertTask = (sql: SqlClient.SqlClient, id: string) => sql`
  INSERT INTO scheduled_tasks ${sql.insert({
    task_id: id,
    title: "task",
    prompt: "Run",
    enabled: 1,
    schedule_json: '{"type":"interval","everyMs":60000}',
    project_id: "project",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"test"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    next_run_at: null,
    last_run_status: "never",
    run_count: 0,
    created_by: "user",
    creation_source: "web",
    created_at: "now",
    updated_at: "now",
  })}
`;

const indexSql = (sql: SqlClient.SqlClient) =>
  sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}
  `;

const nextClaimed = `
  SELECT delivery_id FROM scheduled_task_webhook_pending
  WHERE task_id = 'task:a' AND state IN ('dispatching', 'running', 'completed', 'failed')
  ORDER BY due_at, rowid LIMIT 1
`;

const plan = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${nextClaimed}`)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));

describe("169_WebhookTaskDueIndex", () => {
  it.effect("indexes an existing database's deliveries without changing its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 168 });
      yield* insertTask(sql, "task:a");
      yield* insertTask(sql, "task:b");
      yield* insertPending(sql, "late", "task:a", 3, "dispatching");
      yield* insertPending(sql, "first", "task:a", 2, "running");
      yield* insertPending(sql, "tied", "task:a", 2, "dispatching");
      yield* insertPending(sql, "waiting", "task:a", 1, "pending");
      yield* insertPending(sql, "other", "task:b", 1, "dispatching");
      const rows = () => sql`SELECT rowid, * FROM scheduled_task_webhook_pending ORDER BY rowid`;
      const stored = yield* rows();
      assert.lengthOf(yield* indexSql(sql), 0);
      assert.include(yield* plan(sql), "TEMP B-TREE");
      assert.deepEqual(yield* sql.unsafe(nextClaimed), [{ delivery_id: "first" }]);

      yield* runMigrations({ toMigrationInclusive: 169 });

      assert.deepEqual(yield* rows(), stored);
      const seek = yield* plan(sql);
      assert.include(seek, INDEX);
      assert.notInclude(seek, "TEMP B-TREE");
      assert.deepEqual(yield* sql.unsafe(nextClaimed), [{ delivery_id: "first" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("makes the same index on a new database and when it runs again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const first = yield* indexSql(sql);
      assert.lengthOf(first, 1);
      yield* Migration169;
      yield* Migration169;
      assert.deepEqual(yield* indexSql(sql), first);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
