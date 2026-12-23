import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as MilestoneHub from "../../milestones/MilestoneHub.ts";
import * as WorkflowStore from "../../workflows/WorkflowStore.ts";
import { runMigrations } from "../Migrations.ts";
import Migration172 from "./172_WorkflowRunResultPreviews.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const report = { summary: "Shipped\nwith notes", log: "x".repeat(5_000) };
const preview = { summary: "Shipped" };

const insertRun = (sql: SqlClient.SqlClient, id: string, result: unknown) => sql`
  INSERT INTO workflow_runs (
    run_id, workflow, version, engine_tag, idempotency_key, title, status, result_json,
    started_at, updated_at, ended_at
  ) VALUES (
    ${id}, 'intake', 1, 'intake@1', ${id}, ${id}, 'completed', ${JSON.stringify(result)},
    '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z'
  )
`;

describe("172_WorkflowRunResultPreviews", () => {
  it.effect("keeps an existing database's results, and lists their previews", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 171 });
      yield* insertRun(sql, "large", report);
      yield* insertRun(sql, "small", "done");
      const rows = () => sql`SELECT * FROM workflow_runs ORDER BY run_id`;
      const before = yield* rows();

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 172 }), [
        [172, "WorkflowRunResultPreviews"],
      ]);
      assert.deepEqual(yield* rows(), before);

      yield* Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const results = (listed: ReadonlyArray<WorkflowStore.RunSummaryRow>) =>
          Object.fromEntries(listed.map((run) => [run.run_id, JSON.parse(run.result_json!)]));
        const previews = { large: preview, small: "done" };
        assert.deepEqual(results(yield* store.runs(undefined, "preview")), previews);
        assert.deepEqual(yield* sql`SELECT * FROM workflow_run_result_previews`, [
          { run_id: "large", preview_json: JSON.stringify(preview) },
        ]);
        // Read again, from what the first list saved, and in full where the whole is asked for.
        assert.deepEqual(results(yield* store.runs("completed", "preview")), previews);
        assert.deepEqual(results(yield* store.runs(undefined)), { large: report, small: "done" });
      }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(MilestoneHub.layer))));

      yield* sql`DELETE FROM workflow_runs WHERE run_id = 'large'`;
      assert.lengthOf(yield* sql`SELECT * FROM workflow_run_result_previews`, 0);
    }).pipe(Effect.provide(database)),
  );

  it.effect("keeps the previews of a database that already has the table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* insertRun(sql, "large", report);
      yield* sql`INSERT INTO workflow_run_result_previews VALUES ('large', '"kept"')`;
      yield* Migration172;
      assert.deepEqual(yield* sql`SELECT * FROM workflow_run_result_previews`, [
        { run_id: "large", preview_json: '"kept"' },
      ]);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(database)),
  );
});
