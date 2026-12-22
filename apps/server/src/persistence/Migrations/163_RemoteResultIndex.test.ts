import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration163 from "./163_RemoteResultIndex.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const INDEX = "orchestration_v2_projection_subagents_remote_result_idx";

const insertTask = (
  sql: SqlClient.SqlClient,
  id: string,
  threadId: string,
  payload: string,
  completionDeliveryState: string | null = null,
) => sql`
  INSERT INTO orchestration_v2_projection_subagents (
    subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at,
    completion_delivery_state, payload_json
  ) VALUES (
    ${id}, ${threadId}, 'node:parent', 'codex', 'app_owned', 'completed',
    '2026-12-01T00:00:00.000Z', ${completionDeliveryState}, ${payload}
  )
`;

const remoteTask = (
  remoteResultRunId: string | undefined,
  completionDelivery?: { readonly state: string; readonly sharedRemoteResult?: true },
) =>
  JSON.stringify({
    status: "completed",
    result: "All green.",
    remoteChild: { environmentId: "environment:box", threadId: "thread:box" },
    ...(remoteResultRunId === undefined ? {} : { remoteResultRunId }),
    ...(completionDelivery === undefined
      ? {}
      : { completionDelivery: { observedByRunId: null, ...completionDelivery } }),
  });

// Two follow-ups answered by one run there, one of them holding the delivery, many tasks that
// predate remoteResultRunId, another thread with the same answer, and a row that is not JSON.
const seed = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      yield* insertTask(sql, `task:old-${i}`, "thread:parent", remoteTask(undefined));
    }
    yield* insertTask(sql, "task:owner", "thread:parent", remoteTask("run:box-later"));
    yield* insertTask(
      sql,
      "task:shared",
      "thread:parent",
      remoteTask("run:box-later", { state: "disposed", sharedRemoteResult: true }),
      "disposed",
    );
    yield* insertTask(sql, "task:other-parent", "thread:other", remoteTask("run:box-later"));
    yield* insertTask(sql, "task:broken", "thread:parent", "{not json");
  });

const indexSql = (sql: SqlClient.SqlClient) =>
  sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}
  `;

// ProjectionStore's subagentRemoteResult read: the owner of an answer, then its sharers.
const resultRead = (shared: boolean) => `
  SELECT subagent_id FROM orchestration_v2_projection_subagents AS subagent
  WHERE thread_id = 'thread:parent'
    AND json_valid(payload_json)
    AND json_extract(payload_json, '$.remoteResultRunId') = 'run:box-later'
    AND json_extract(payload_json, '$.remoteChild.environmentId') = 'environment:box'
    AND json_extract(payload_json, '$.remoteChild.threadId') = 'thread:box'
    ${
      shared
        ? "AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') = 1"
        : `AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') IS NULL
           AND completion_delivery_state IS NOT 'disposed'`
    }
  ORDER BY subagent_id
`;

const plan = (sql: SqlClient.SqlClient, statement: string) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));

it.layer(layer)("163_RemoteResultIndex", (it) => {
  it.effect("indexes an existing database's remote results without changing its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 162 });
      yield* seed(sql);
      assert.lengthOf(yield* indexSql(sql), 0);
      const rows = () =>
        sql`SELECT rowid, * FROM orchestration_v2_projection_subagents ORDER BY rowid`;
      const stored = yield* rows();
      const ids = (statement: string) =>
        sql
          .unsafe<{ readonly subagent_id: string }>(statement)
          .pipe(Effect.map((found) => found.map((row) => row.subagent_id)));
      const before = { owner: yield* ids(resultRead(false)), shared: yield* ids(resultRead(true)) };
      assert.deepEqual(before, { owner: ["task:owner"], shared: ["task:shared"] });

      yield* runMigrations({ toMigrationInclusive: 163 });

      assert.deepEqual(yield* rows(), stored);
      assert.lengthOf(yield* indexSql(sql), 1);
      assert.deepEqual(
        { owner: yield* ids(resultRead(false)), shared: yield* ids(resultRead(true)) },
        before,
      );
      for (const shared of [false, true]) {
        const used = yield* plan(sql, resultRead(shared));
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
      yield* Migration163;
      yield* Migration163;
      assert.deepEqual(yield* indexSql(sql), first);
    }),
  );
});
