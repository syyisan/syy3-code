import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration158 from "./158_LiveWindowReadIndexes.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const INDEXES = [
  "run_attempts_live_idx",
  "provider_turns_live_idx",
  "provider_turns_node_idx",
  "checkpoints_live_idx",
  "checkpoints_baseline_idx",
  "checkpoints_latest_ready_idx",
  "checkpoints_run_idx",
  "checkpoints_node_idx",
].map((name) => `orchestration_v2_projection_${name}`);

const definitions = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND name IN ${sql.in(INDEXES)} ORDER BY name
  `;

const plan = (sql: SqlClient.SqlClient, statement: string) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));

// One thread with a long finished history and a few live rows, plus a second thread that
// shares none of them.
const seed = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_thread_id, status, payload_json)
      SELECT 'attempt:' || i, CASE WHEN i % 10 = 0 THEN 'thread:other' ELSE 'thread:long' END,
        'run:' || i, 1, 'node:' || i, 'codex', 'provider-thread:a',
        CASE WHEN i IN (1999, 2000) THEN 'running' ELSE 'completed' END, '{}'
      FROM n
    `;
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
          status, payload_json)
      SELECT 'turn:' || i, CASE WHEN i % 10 = 0 THEN 'thread:other' ELSE 'thread:long' END,
        'provider-thread:a', 'node:' || i, 'attempt:' || i, i,
        CASE WHEN i IN (1999, 2000) THEN 'running' ELSE 'completed' END, '{}'
      FROM n
    `;
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, run_id, node_id, ordinal_within_scope,
          app_run_ordinal, status, captured_at, payload_json)
      SELECT 'checkpoint:' || i, CASE WHEN i % 10 = 0 THEN 'thread:other' ELSE 'thread:long' END,
        'scope:' || i, CASE WHEN i = 1 THEN NULL ELSE 'run:' || i END, 'node:' || i,
        CASE WHEN i = 1 THEN 0 ELSE 1 END, i, CASE WHEN i = 1998 THEN 'pending' ELSE 'ready' END,
        '0', '{}'
      FROM n
    `;
  });

// The reads ProjectionStore makes when it opens a thread, as they were with one OR per table
// and as each branch now seeks.
const cohort = JSON.stringify(["run:1500", "run:1501"]);
const reads = {
  attempts: {
    old: (sql: SqlClient.SqlClient) => sql`
      SELECT attempt_id AS id FROM orchestration_v2_projection_run_attempts
      WHERE thread_id = 'thread:long' AND (status IN ('pending','starting','running','waiting')
        OR run_id IN (SELECT value FROM json_each(${cohort}))) ORDER BY id`,
    statement: `
      SELECT attempt_id AS id FROM orchestration_v2_projection_run_attempts
      WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_run_attempts
          INDEXED BY orchestration_v2_projection_run_attempts_live_idx
        WHERE thread_id = 'thread:long' AND status IN ('pending','starting','running','waiting')
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_run_attempts
          INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
        WHERE thread_id = 'thread:long' AND run_id IN (SELECT value FROM json_each('${cohort}'))
      ) ORDER BY id`,
    indexes: ["run_attempts_live_idx", "run_attempts_thread_idx"],
  },
  providerTurns: {
    old: (sql: SqlClient.SqlClient) => sql`
      SELECT provider_turn_id AS id FROM orchestration_v2_projection_provider_turns
      WHERE thread_id = 'thread:long' AND (status IN ('starting','running','waiting')
        OR node_id IN (SELECT value FROM json_each(${'["node:1500"]'}))) ORDER BY id`,
    statement: `
      SELECT provider_turn_id AS id FROM orchestration_v2_projection_provider_turns
      WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_provider_turns
          INDEXED BY orchestration_v2_projection_provider_turns_live_idx
        WHERE thread_id = 'thread:long' AND status IN ('starting','running','waiting')
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_provider_turns
          INDEXED BY orchestration_v2_projection_provider_turns_node_idx
        WHERE node_id IN (SELECT value FROM json_each('["node:1500"]'))
      ) AND +thread_id = 'thread:long' ORDER BY id`,
    indexes: ["provider_turns_live_idx", "provider_turns_node_idx"],
  },
  checkpoints: {
    old: (sql: SqlClient.SqlClient) => sql`
      SELECT checkpoint_id AS id FROM orchestration_v2_projection_checkpoints
      WHERE thread_id = 'thread:long' AND (status IN ('pending','capturing')
        OR (run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready')
        OR checkpoint_id = (
          SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = 'thread:long' AND status = 'ready' AND app_run_ordinal IS NOT NULL
          ORDER BY app_run_ordinal DESC LIMIT 1)
        OR run_id IN (SELECT value FROM json_each(${cohort}))
        OR node_id IN (SELECT value FROM json_each(${'["node:1500"]'}))) ORDER BY id`,
    statement: `
      SELECT checkpoint_id AS id FROM orchestration_v2_projection_checkpoints
      WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_checkpoints
          INDEXED BY orchestration_v2_projection_checkpoints_live_idx
        WHERE thread_id = 'thread:long' AND status IN ('pending','capturing')
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_checkpoints
          INDEXED BY orchestration_v2_projection_checkpoints_baseline_idx
        WHERE thread_id = 'thread:long'
          AND run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready'
        UNION ALL
        SELECT rowid FROM (
          SELECT rowid FROM orchestration_v2_projection_checkpoints
            INDEXED BY orchestration_v2_projection_checkpoints_latest_ready_idx
          WHERE thread_id = 'thread:long' AND status = 'ready' AND app_run_ordinal IS NOT NULL
          ORDER BY app_run_ordinal DESC LIMIT 1
        )
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_checkpoints
          INDEXED BY orchestration_v2_projection_checkpoints_run_idx
        WHERE run_id IN (SELECT value FROM json_each('${cohort}'))
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_checkpoints
          INDEXED BY orchestration_v2_projection_checkpoints_node_idx
        WHERE node_id IN (SELECT value FROM json_each('["node:1500"]'))
      ) AND +thread_id = 'thread:long' ORDER BY id`,
    indexes: [
      "checkpoints_live_idx",
      "checkpoints_baseline_idx",
      "checkpoints_latest_ready_idx",
      "checkpoints_run_idx",
      "checkpoints_node_idx",
    ],
  },
} as const;

it.layer(layer)("158_LiveWindowReadIndexes", (it) => {
  it.effect("keeps the rows and returns the same ones through the new indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 157 });
      yield* seed(sql);
      assert.lengthOf(yield* definitions(sql), 0);
      const tables = [
        "orchestration_v2_projection_run_attempts",
        "orchestration_v2_projection_provider_turns",
        "orchestration_v2_projection_checkpoints",
      ];
      const rows = () =>
        Effect.forEach(tables, (table) =>
          sql.unsafe(`SELECT rowid, * FROM ${table} ORDER BY rowid`),
        );
      const stored = yield* rows();
      const before = {
        attempts: yield* reads.attempts.old(sql),
        providerTurns: yield* reads.providerTurns.old(sql),
        checkpoints: yield* reads.checkpoints.old(sql),
      };
      // The live rows, the window's and the diff of the last finished turn are few.
      assert.deepEqual(
        before.attempts.map((row) => row.id),
        ["attempt:1500", "attempt:1501", "attempt:1999", "attempt:2000"].filter(
          (id) => Number(id.split(":")[1]) % 10 !== 0,
        ),
      );
      assert.isBelow(before.checkpoints.length, 10);

      yield* runMigrations({ toMigrationInclusive: 158 });

      assert.deepEqual(yield* rows(), stored);
      assert.lengthOf(yield* definitions(sql), INDEXES.length);
      for (const [name, read] of Object.entries(reads)) {
        assert.deepEqual(
          yield* sql.unsafe(read.statement),
          before[name as keyof typeof before],
          name,
        );
        const used = yield* plan(sql, read.statement);
        for (const index of read.indexes) {
          assert.include(used, `orchestration_v2_projection_${index}`, used);
        }
        // A bare SCAN of the table is the read of every row it ever wrote.
        for (const line of used.split("\n")) {
          assert.notMatch(line, /^SCAN orchestration_v2_projection_\w+$/, used);
        }
      }
    }),
  );

  it.effect("makes the same indexes when it runs again or they are already there", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 158 });
      const first = yield* definitions(sql);
      assert.lengthOf(first, INDEXES.length);
      yield* Migration158;
      yield* Migration158;
      assert.deepEqual(yield* definitions(sql), first);
      // A run that stopped after some of its indexes.
      yield* sql`DROP INDEX orchestration_v2_projection_checkpoints_run_idx`;
      yield* sql`DROP INDEX orchestration_v2_projection_provider_turns_live_idx`;
      yield* Migration158;
      assert.deepEqual(yield* definitions(sql), first);
    }),
  );
});
