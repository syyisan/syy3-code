import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration171 from "./171_WorkflowStepThreadIndexes.ts";

const INDEX = "orchestration_v2_projection_threads_active_shell_idx";

const insertThread = (sql: SqlClient.SqlClient, id: string, payload: string) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    created_at, updated_at, payload_json
  ) VALUES (
    ${id}, 'project:a', ${id}, 'codex', 'full-access', 'default',
    '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${payload}
  )
`;

const steps = `
  SELECT t.thread_id,
    CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.workflowStep') END AS step
  FROM orchestration_v2_projection_threads t INDEXED BY ${INDEX}
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
  ORDER BY t.updated_at, t.thread_id
`;

const parsesPayload = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly p4: string | null }>(`EXPLAIN ${steps}`)
    .pipe(
      Effect.map((ops) =>
        ops.some((op) => typeof op.p4 === "string" && op.p4.includes("$.lineage.workflowStep")),
      ),
    );

const definition = (sql: SqlClient.SqlClient) =>
  sql`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}`;

describe("171_WorkflowStepThreadIndexes", () => {
  it.effect("lets an existing database's index answer which threads are workflow steps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 170 });
      yield* insertThread(sql, "listed", JSON.stringify({ lineage: { rootThreadId: "listed" } }));
      // A payload SQLite cannot parse reads as null instead of failing the whole list.
      yield* insertThread(sql, "malformed", "{not json");
      yield* insertThread(sql, "step", JSON.stringify({ lineage: { workflowStep: true } }));
      const before = yield* sql.unsafe(steps);
      assert.isTrue(yield* parsesPayload(sql));

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 171 }), [
        [171, "WorkflowStepThreadIndexes"],
      ]);

      assert.isFalse(yield* parsesPayload(sql));
      assert.deepEqual(yield* sql.unsafe(steps), before);
      assert.deepEqual(before, [
        { thread_id: "listed", step: null },
        { thread_id: "malformed", step: null },
        { thread_id: "step", step: 1 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  // Earlier builds adopted upstream databases with this index and forgot the row that added it.
  it.effect("ends with the same index in a new database and in one that already has it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const created = yield* definition(sql);
      assert.lengthOf(created, 1);
      assert.isFalse(yield* parsesPayload(sql));
      yield* Migration171;
      assert.deepEqual(yield* definition(sql), created);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
