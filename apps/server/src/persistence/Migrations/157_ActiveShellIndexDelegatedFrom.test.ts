import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration157 from "./157_ActiveShellIndexDelegatedFrom.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const INDEX = "orchestration_v2_projection_threads_active_shell_idx";

const insertThread = (
  sql: SqlClient.SqlClient,
  name: string,
  payload: string,
  options: { readonly archived?: boolean; readonly deleted?: boolean } = {},
) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    created_at, updated_at, archived_at, deleted_at, payload_json
  ) VALUES (
    ${`thread:${name}`}, 'project:a', ${name}, 'codex', 'full-access', 'default',
    '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
    ${options.archived === true ? "2026-12-02T00:00:00.000Z" : null},
    ${options.deleted === true ? "2026-12-02T00:00:00.000Z" : null}, ${payload}
  )
`;

// The reads the index serves: ProjectionStore.listActiveShellIndex and listOlderSettledThreads.
// The expressions must stay identical to the index's.
const field = (path: string) =>
  `CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '${path}') END`;
const shellRead = `
  SELECT t.thread_id,
    ${field("$.lineage.relationshipToParent")} AS relationship,
    ${field("$.delegatedFrom.environmentId")} AS delegated_environment,
    ${field("$.delegatedFrom.threadId")} AS delegated_thread,
    ${field("$.delegatedFrom.title")} AS delegated_title,
    ${field("$.settledOverride")} AS settled_override,
    ${field("$.settledAt")} AS settled_at
  FROM orchestration_v2_projection_threads t
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
  ORDER BY t.updated_at ASC, t.thread_id ASC
`;

const indexSql = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND name = ${INDEX}
  `;

const plan = (sql: SqlClient.SqlClient, statement: string) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));

// Whether the read's bytecode evaluates the field itself, which it only does for a field the
// index does not hold.
const parsesDelegatedFrom = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly p4: string | null }>(`EXPLAIN ${shellRead}`)
    .pipe(
      Effect.map((ops) =>
        ops.some((op) => typeof op.p4 === "string" && op.p4.includes("$.delegatedFrom")),
      ),
    );

it.layer(layer)("157_ActiveShellIndexDelegatedFrom", (it) => {
  it.effect("keeps every read's result and lets the index cover the delegatedFrom fields", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 156 });
      const delegated = JSON.stringify({
        lineage: { rootThreadId: "thread:delegated", relationshipToParent: null },
        delegatedFrom: { environmentId: "env:origin", threadId: "thread:origin", title: "Origin" },
        settledOverride: "settled",
        settledAt: "2026-11-01T00:00:00.000Z",
      });
      yield* insertThread(sql, "delegated", delegated);
      yield* insertThread(
        sql,
        "plain",
        JSON.stringify({ lineage: { rootThreadId: "thread:plain" }, settledOverride: null }),
      );
      yield* insertThread(sql, "archived", delegated, { archived: true });
      yield* insertThread(sql, "deleted", delegated, { deleted: true });
      // A payload SQLite cannot parse reads as null instead of failing the whole list.
      yield* insertThread(sql, "malformed", "{not json");
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        )
        SELECT 'thread:bulk-' || i, 'project:a', 'bulk', 'codex', 'full-access', 'default',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.' || printf('%03d', i) || 'Z',
          json_object(
            'lineage', json_object('rootThreadId', 'thread:bulk-' || i),
            'delegatedFrom', CASE WHEN i % 7 = 0 THEN json_object(
              'environmentId', 'env:origin', 'threadId', 'thread:origin-' || i, 'title', 'Bulk'
            ) END
          )
        FROM n
      `;

      const before = yield* sql.unsafe(shellRead);
      assert.lengthOf(before, 503);
      assert.notInclude((yield* indexSql(sql))[0]?.sql ?? "", "$.delegatedFrom.environmentId");
      // Before, the delegatedFrom fields are parsed out of each row's payload.
      assert.isTrue(yield* parsesDelegatedFrom(sql));

      yield* runMigrations({ toMigrationInclusive: 157 });

      assert.deepEqual(yield* sql.unsafe(shellRead), before);
      const definition = yield* indexSql(sql);
      assert.lengthOf(definition, 1);
      for (const path of ["environmentId", "threadId", "title"]) {
        assert.include(definition[0]!.sql, `$.delegatedFrom.${path}`);
      }
      const after = yield* plan(sql, shellRead);
      assert.include(after, INDEX);
      assert.notInclude(after, "TEMP B-TREE");
      assert.isFalse(yield* parsesDelegatedFrom(sql));
    }),
  );

  it.effect("rebuilds to the same index when it runs again or the index is already there", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 157 });
      yield* insertThread(sql, "one", JSON.stringify({ lineage: { rootThreadId: "thread:one" } }));
      const first = yield* indexSql(sql);
      const rows = yield* sql.unsafe(shellRead);
      // A run stopped before it was recorded starts from the same data, and a database an
      // upstream build migrated already holds this index.
      yield* Migration157;
      yield* Migration157;
      assert.deepEqual(yield* indexSql(sql), first);
      // The index gone: a run that was interrupted between its two statements.
      yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
      yield* Migration157;
      assert.deepEqual(yield* indexSql(sql), first);
      assert.deepEqual(yield* sql.unsafe(shellRead), rows);
    }),
  );
});
