import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const insertFolder = (sql: SqlClient.SqlClient, root: string, fields: object = {}) => sql`
  INSERT INTO task_folders ${sql.insert({
    root,
    real_root: root,
    project_id: "project",
    project_root: "/shop",
    anchor: "/shop",
    project_path: root,
    project_is_worktree: 0,
    repositories_json: "[]",
    created_at: "now",
    ...fields,
  })}
`;

const baseBranches = (sql: SqlClient.SqlClient) =>
  sql`SELECT root, base_branch FROM task_folders ORDER BY root`;

describe("170_TaskFolderBaseBranch", () => {
  it.effect("adds an empty base branch to an existing database's task folders", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 169 });
      yield* insertFolder(sql, "/worktrees/a");
      const stored = yield* sql`SELECT * FROM task_folders`;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 170 }), [
        [170, "TaskFolderBaseBranch"],
      ]);

      assert.deepEqual(yield* sql`SELECT * FROM task_folders`, [
        { ...stored[0], base_branch: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  // Earlier builds adopted upstream databases with this column and forgot the row that added it.
  it.effect("keeps the base branches of a database that already has the column", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 169 });
      yield* sql`ALTER TABLE task_folders ADD COLUMN base_branch TEXT`;
      yield* insertFolder(sql, "/worktrees/a", { base_branch: "release" });

      yield* runMigrations({ toMigrationInclusive: 170 });

      assert.deepEqual(yield* baseBranches(sql), [
        { root: "/worktrees/a", base_branch: "release" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("gives a new database the column", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* insertFolder(sql, "/worktrees/a");
      assert.deepEqual(yield* baseBranches(sql), [{ root: "/worktrees/a", base_branch: null }]);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
