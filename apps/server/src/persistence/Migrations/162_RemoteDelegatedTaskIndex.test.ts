import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  OPEN_REMOTE_DELEGATED_TASK,
  REMOTE_DELEGATED_TASK_CONDITION,
} from "../../orchestration-v2/remoteDelegatedTask.ts";
import { runMigrations } from "../Migrations.ts";
import Migration162 from "./162_RemoteDelegatedTaskIndex.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const INDEX = "orchestration_v2_projection_subagents_remote_idx";

const insertTask = (
  sql: SqlClient.SqlClient,
  id: string,
  threadId: string,
  payload: string,
  options: { readonly origin?: string; readonly childThreadId?: string } = {},
) => sql`
  INSERT INTO orchestration_v2_projection_subagents (
    subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
    updated_at, payload_json
  ) VALUES (
    ${id}, ${threadId}, 'node:parent', 'codex', ${options.childThreadId ?? null},
    ${options.origin ?? "app_owned"}, 'completed', '2026-12-01T00:00:00.000Z', ${payload}
  )
`;

const remoteChild = (stoppedThere?: boolean) => ({
  environmentId: "environment:box",
  threadId: "thread:box",
  ...(stoppedThere === undefined ? {} : { stoppedThere }),
});

// Many settled remote tasks in one thread, one task still running there, one stop still owed,
// a local task with its own child thread, and a row whose payload is not JSON.
const seed = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      yield* insertTask(
        sql,
        `task:settled-${i}`,
        "thread:automation",
        JSON.stringify({ status: "completed", result: "done", remoteChild: remoteChild() }),
      );
    }
    yield* insertTask(
      sql,
      "task:running",
      "thread:open",
      JSON.stringify({ status: "running", result: null, remoteChild: remoteChild() }),
    );
    yield* insertTask(
      sql,
      "task:stop-owed",
      "thread:stopped",
      JSON.stringify({ status: "cancelled", result: "stopped", remoteChild: remoteChild(false) }),
    );
    yield* insertTask(
      sql,
      "task:local",
      "thread:local",
      JSON.stringify({ status: "running", result: null }),
      { childThreadId: "thread:child" },
    );
    yield* insertTask(sql, "task:broken", "thread:broken", "{not json");
  });

const indexSql = (sql: SqlClient.SqlClient) =>
  sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}
  `;

// The reads ProjectionStore makes through the index: startup recovery and the active shell index.
const recoveryRead = `
  SELECT subagent_id FROM orchestration_v2_projection_subagents
    INDEXED BY ${INDEX}
  WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
    AND ${OPEN_REMOTE_DELEGATED_TASK} = 1
  ORDER BY subagent_id
`;
const shellRead = `
  SELECT DISTINCT thread_id FROM orchestration_v2_projection_subagents
    INDEXED BY ${INDEX}
  WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
  ORDER BY thread_id
`;

const plan = (sql: SqlClient.SqlClient, statement: string) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));

it.layer(layer)("162_RemoteDelegatedTaskIndex", (it) => {
  it.effect("indexes an existing database's remote tasks without changing its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 161 });
      yield* seed(sql);
      assert.lengthOf(yield* indexSql(sql), 0);
      const rows = () =>
        sql`SELECT rowid, * FROM orchestration_v2_projection_subagents ORDER BY rowid`;
      const stored = yield* rows();

      yield* runMigrations({ toMigrationInclusive: 162 });

      assert.deepEqual(yield* rows(), stored);
      assert.lengthOf(yield* indexSql(sql), 1);
      assert.deepEqual(
        (yield* sql.unsafe<{ readonly subagent_id: string }>(recoveryRead)).map(
          (row) => row.subagent_id,
        ),
        ["task:running", "task:stop-owed"],
      );
      assert.deepEqual(
        (yield* sql.unsafe<{ readonly thread_id: string }>(shellRead)).map((row) => row.thread_id),
        ["thread:automation", "thread:open", "thread:stopped"],
      );
      for (const read of [recoveryRead, shellRead]) {
        const used = yield* plan(sql, read);
        assert.include(used, INDEX, used);
      }
    }),
  );

  it.effect("makes the same index on a new database and when it runs again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const first = yield* indexSql(sql);
      assert.lengthOf(first, 1);
      yield* Migration162;
      yield* Migration162;
      assert.deepEqual(yield* indexSql(sql), first);
    }),
  );
});
