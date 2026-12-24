import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as MilestoneHub from "../../milestones/MilestoneHub.ts";
import * as WorkflowStore from "../../workflows/WorkflowStore.ts";
import { runMigrations } from "../Migrations.ts";
import Migration173 from "./173_WorkflowStepThreadIndex.ts";
import Migration174 from "./174_WorkflowRunsByWorkflowIndex.ts";
import Migration175 from "./175_WorkflowExpiryIndexes.ts";
import Migration176 from "./176_WorkflowRunningStepIndex.ts";
import Migration177 from "./177_WorkflowRunsParentWaitIndex.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const withStore = Effect.provide(WorkflowStore.layer.pipe(Layer.provide(MilestoneHub.layer)));

const TABLES = ["workflow_runs", "workflow_steps", "workflow_mail", "workflow_signals"];

/** The indexes that the statements `read` runs would use now. */
const indexesUsed = Effect.fnUntraced(function* (read: Effect.Effect<unknown>) {
  const sql = yield* SqlClient.SqlClient;
  const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
  yield* read.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) => {
      statements.push(statement.compile());
      return Effect.succeed(statement);
    }),
  );
  const plans = yield* Effect.forEach(statements, ([query, params]) =>
    sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
  );
  return plans.flatMap((plan) =>
    plan.flatMap((row) => /INDEX (workflow_\w+)/.exec(row.detail)?.[1] ?? []),
  );
});

const added = {
  latestThreads: ["workflow_steps_thread"],
  page: ["workflow_runs_workflow_started"],
  mailExpire: ["workflow_mail_expires_at", "workflow_signals_kept_until"],
  runResumed: ["workflow_steps_running"],
  cancelsCutShort: ["workflow_steps_running"],
  untold: ["workflow_runs_parent_wait"],
  children: ["workflow_runs_parent_wait"],
};

const used = Effect.gen(function* () {
  const store = yield* WorkflowStore.WorkflowStore;
  const reads: Record<keyof typeof added, Effect.Effect<unknown>> = {
    latestThreads: store.latestThreads(["parent"]),
    page: store.runsWhere({ workflow: "intake", before: "child", limit: 25, omitResult: true }),
    mailExpire: store.mailExpire,
    runResumed: store.runResumed("parent"),
    cancelsCutShort: store.cancelsCutShort("onEnd"),
    untold: store.untold,
    children: store.children("parent", "all"),
  };
  return yield* Effect.all(
    Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, indexesUsed(read)])),
  );
});

const definitions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND sql IS NOT NULL AND ${sql.in("tbl_name", TABLES)} ORDER BY name
  `;
});

describe("173 to 177, the workflow read indexes", () => {
  it.effect("give an existing database's workflow reads an index, and keep its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 172 });
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* WorkflowStore.WorkflowStore;
          for (const runId of ["parent", "child"]) {
            yield* store.runStarted({
              runId,
              workflow: "intake",
              version: 1,
              engineTag: "intake@1",
              idempotencyKey: runId,
              input: {},
              parent: runId === "child" ? { runId: "parent", wait: "child" } : undefined,
            });
          }
          // The store writes a column that migration 191 adds.
          yield* sql`
            INSERT INTO workflow_steps (run_id, name, kind, status, attempts, started_at)
            VALUES ('parent', 'write', 'agent', 'running', 1, '2026-01-01T00:00:00.000Z')
          `;
          yield* store.stepThread("parent", "write", "thread-1", null, "turn-1");
          yield* store.mailPut({
            signalId: "kept",
            address: { runId: "parent", wait: "later" },
            valueJson: "1",
            expiresAt: "2999-01-01T00:00:00.000Z",
          });
          const before = yield* used;
          for (const [read, names] of Object.entries(added)) {
            for (const name of names) assert.notInclude(before[read]!, name, read);
          }
          const rows = Effect.forEach(TABLES, (table) =>
            sql.unsafe(`SELECT rowid, * FROM ${table} ORDER BY rowid`),
          );
          const stored = yield* rows;

          yield* runMigrations({ toMigrationInclusive: 177 });

          assert.deepEqual(yield* rows, stored);
          const after = yield* used;
          for (const [read, names] of Object.entries(added)) {
            assert.includeMembers(after[read]!, names, read);
          }
          assert.deepEqual(
            yield* store.latestThreads(["parent"]),
            new Map([["parent", { threadId: "thread-1", environmentId: null }]]),
          );
        }),
      );
      const created = yield* runMigrations().pipe(
        Effect.andThen(definitions),
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      assert.deepEqual(yield* definitions, created);
    }).pipe(Effect.provide(database)),
  );

  it.effect("keep the parent index when replacing it fails, and finish on the next start", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 172 });
      const parentIndexes = Effect.map(definitions, (rows) =>
        rows
          .map((row) => String(row.name))
          .filter((name) => name.startsWith("workflow_runs_parent")),
      );
      // An index cannot take the name of a table, so 177 fails after its DROP INDEX.
      yield* sql`CREATE TABLE workflow_runs_parent_wait (id TEXT)`;
      yield* Effect.flip(runMigrations({ toMigrationInclusive: 177 }));
      assert.deepEqual(yield* parentIndexes, ["workflow_runs_parent"]);

      yield* sql`DROP TABLE workflow_runs_parent_wait`;
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 177 }), [
        [177, "WorkflowRunsParentWaitIndex"],
      ]);
      assert.deepEqual(yield* parentIndexes, ["workflow_runs_parent_wait"]);
    }).pipe(Effect.provide(database)),
  );

  // Earlier builds adopted upstream databases with these and forgot the rows that added them.
  it.effect("change nothing in a database that already has them", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const created = yield* definitions;
      for (const migration of [
        Migration173,
        Migration174,
        Migration175,
        Migration176,
        Migration177,
      ]) {
        yield* migration;
      }
      assert.deepEqual(yield* definitions, created);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(database)),
  );
});
