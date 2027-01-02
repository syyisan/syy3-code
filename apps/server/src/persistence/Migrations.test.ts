import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { migrationManifest as desktopMigrationManifest } from "@t3tools/shared/databaseMigrationHistory";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import Migration152 from "./Migrations/152_ScheduledRunPromptIndex.ts";
import Migration153 from "./Migrations/153_RunRestartContinuationIndex.ts";
import Migration198 from "./Migrations/198_WorkflowRunReferenceLookup.ts";
import {
  upstreamHistoryTail,
  upstreamThrough124Tail,
  upstreamThrough126Tail,
  upstreamThrough128Tail,
} from "./testkit/upstreamMigrationHistory.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it("uses the same migration manifest as desktop home import", () => {
    assert.deepStrictEqual(migrationManifest, [...desktopMigrationManifest]);
  });

  it.effect("upgrades a fork database without skipping upstream migrations", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* runMigrations({ toMigrationInclusive: 54 }),
        migrationManifest.filter(([id]) => id <= 54),
      );
      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["fresh", "fork at 197", "fork at 197 with inherited indexes"] as const)(
    "installs workflow reference indexes on a database %s",
    (shape) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const upgrade = shape !== "fresh";
        if (upgrade) {
          yield* runMigrations({ toMigrationInclusive: 197 });
          yield* sql`
          INSERT INTO workflow_run_references (
            run_id, kind, key, address_json, title, url, steps_json, origin, noted_at
          ) VALUES (
            'old-run', 'pullRequest', '43', '{}', 'Fix', 'https://example.com/pull/43',
            '[]', 'step', '2026-01-01T00:00:00.000Z'
          )
        `;
        }
        if (shape === "fork at 197 with inherited indexes") yield* Migration198;
        const applied = yield* runMigrations({ toMigrationInclusive: 198 });
        if (upgrade) assert.deepStrictEqual(applied, [[198, "WorkflowRunReferenceLookup"]]);
        else assert.includeDeepMembers(applied, [[198, "WorkflowRunReferenceLookup"]]);
        const indexes = yield* sql<{ name: string }>`
        SELECT name FROM pragma_index_list('workflow_run_references')
        WHERE name IN ('workflow_run_references_key', 'workflow_run_references_url')
        ORDER BY name
      `;
        assert.deepStrictEqual(
          indexes.map(({ name }) => name),
          ["workflow_run_references_key", "workflow_run_references_url"],
        );
        const refs = yield* sql<{ run_id: string }>`
        SELECT run_id FROM workflow_run_references WHERE url = 'https://example.com/pull/43'
      `;
        assert.deepStrictEqual(
          refs.map(({ run_id }) => run_id),
          upgrade ? ["old-run"] : [],
        );
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 198 }), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("backfills each thread head and retains item order across the progress migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 207 });
      const at = "2026-01-01T00:00:00.000Z";
      for (const id of ["a", "b"])
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES(${id},'p',${id},'codex','full-access','default',${at},${at},'{}')`;
      yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
        VALUES ('e1','thread','a',1,'thread.created',${at},'user','{}','{}',2), ('e2','thread','b',1,'thread.created',${at},'user','{}','{}',2),
          ('e3','thread','a',2,'turn-item.updated',${at},'user','{}','{}',2)`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
        VALUES('i','a',12,'command_execution','running',${at},'{}')`;
      yield* runMigrations();
      assert.deepEqual(
        (yield* sql`SELECT last_sequence FROM orchestration_v2_projection_threads ORDER BY thread_id`).map(
          (row) => row.last_sequence,
        ),
        [3, 2],
      );
      assert.deepEqual(
        (yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx WHERE inline_work_output >= 0 AND thread_id='a'`).map(
          (row) => row.ordinal,
        ),
        [12],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("blames a different build when a known migration sits at another id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (55, 'RemoveRedundantProjectionIndexes')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      const message = String(exit);
      assert.include(message, "55_OrchestrationV2 (recorded: RemoveRedundantProjectionIndexes)");
      assert.include(message, "It was probably written by a different build.");
      assert.notInclude(message, "does not know");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.include(
        String(exit),
        `records migrations this build does not know: ${newerMigrationId}_FutureMainMigration.`,
      );
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      // Migration 199
      assert.notInclude(indexNames, "idx_orch_events_stream_sequence");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 106),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    [199, "CREATE INDEX idx_orch_events_command_id"],
    [200, "orchestration_v2_projection_messages_resuming_idx"],
    [201, "orchestration_v2_projection_subagents_running_native_idx"],
    [202, "orchestration_v2_projection_metadata"],
    [203, "CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx"],
    [204, "orchestration_v2_projection_subagents_id_thread_idx"],
    [205, "CREATE INDEX orchestration_v2_projection_runs_thread_instance_idx"],
    [206, "CREATE TABLE IF NOT EXISTS launch_notices"],
    [207, "CREATE TRIGGER orchestration_v2_thread_item_counts_run_insert"],
  ] as const)(
    "a stop inside migration %s changes nothing, and the next start runs it",
    ([id, statement]) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const schema = sql`SELECT name, sql FROM sqlite_master ORDER BY name`;
        yield* runMigrations({ toMigrationInclusive: id - 1 });
        const before = [yield* schema, yield* history];
        const stopped = yield* Effect.exit(
          runMigrations().pipe(
            Effect.provideService(Statement.CurrentTransformer, (next) =>
              next.compile()[0].includes(statement) ? Effect.die("stopped") : Effect.succeed(next),
            ),
          ),
        );
        assert.isTrue(Exit.isFailure(stopped));
        assert.deepStrictEqual([yield* schema, yield* history], before);

        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([pending]) => pending >= id),
        );
        const recovered = yield* schema;
        const fresh = yield* runMigrations().pipe(
          Effect.andThen(
            Effect.flatMap(
              SqlClient.SqlClient,
              (other) => other`SELECT name, sql FROM sqlite_master ORDER BY name`,
            ),
          ),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        assert.deepStrictEqual(recovered, fresh);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the resuming message index past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 199 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;
      yield* runMigrations({ toMigrationInclusive: 200 });
      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.include(
        indexes.map((index) => index.name),
        "orchestration_v2_projection_messages_resuming_idx",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    // A quarter of the file in each of four readers.
    { platform: "linux", availableMiB: 4096, reads: [0, 33, 66, 99].map((skip) => [skip, 33]) },
    // Three quarters of 64 MiB, so the file does not push itself out of the cache.
    { platform: "linux", availableMiB: 64, reads: [0, 12, 24, 36].map((skip) => [skip, 12]) },
    { platform: "darwin", availableMiB: 4096, reads: [[0, 64]] },
    { platform: "win32", availableMiB: 4096, reads: [] },
  ] as const)(
    "reads a large database ahead of its scans on $platform with $availableMiB MiB free",
    ({ platform, availableMiB, reads }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "migrations-prefetch-" });
        const filename = path.join(dir, "state.sqlite");
        const MiB = 1024 ** 2;
        const progress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
        const spawned: Array<{ args: ReadonlyArray<string>; step: Progress | null }> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipe");
            assert.equal(command.command, "/bin/dd");
            spawned.push({
              args: command.args.map(String),
              step: yield* Ref.get(progress.current),
            });
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 198 });
          yield* sql`CREATE TABLE padding(value BLOB)`;
          yield* sql`INSERT INTO padding VALUES (zeroblob(${130 * MiB}))`;
          yield* runMigrations({ toMigrationInclusive: 199 });
          // Nothing left reads every row, so the next start does not read the file again.
          yield* runMigrations({ toMigrationInclusive: 199 });
        }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename })),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.AvailableMemoryBytes, () => availableMiB * MiB),
          Effect.provideService(HostProcess.TotalMemoryBytes, () => 128 * MiB),
        );
        assert.deepStrictEqual(
          spawned.map(({ args }) => args),
          reads.map(([skip, count]) => [
            `if=${filename}`,
            "of=/dev/null",
            `bs=${MiB}`,
            `skip=${skip}`,
            `count=${count}`,
          ]),
        );
        if (platform === "linux") {
          for (const { step } of spawned) {
            assert.deepStrictEqual(step, { current: 1, total: 1, long: true });
          }
        }
      }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, DatabaseMigrationProgress.layer])),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 70),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects an unknown V2 migration at an id this build has none for", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const known = new Set<number>(migrationManifest.map(([id]) => id));
      const gapId = [...Array(newerMigrationId - 55).keys()]
        .map((offset) => 55 + offset)
        .find((id) => !known.has(id));
      assert.isDefined(gapId);
      // V1 rows another build named differently still open.
      yield* sql`UPDATE effect_sql_migrations SET name = 'OtherBuildV1' WHERE migration_id = 1`;
      assert.deepStrictEqual(yield* runMigrations(), []);

      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${gapId}, 'OtherBuildMigration')
      `;
      const failure = yield* Effect.flip(runMigrations());
      assert.strictEqual(failure._tag, "MigrationError");
      assert.include(failure.message, `${gapId}_OtherBuildMigration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const failure = yield* Effect.flip(runMigrations());
      assert.strictEqual(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 160 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 153 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("150_ScheduledTaskConsumedUsageLimits", () => {
  it.effect("records only finished postponements and drops only unapplied limit resumes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 149 });
      const insertTask = (
        taskId: string,
        usageLimit: {
          readonly message: string | null;
          readonly threadId: string | null;
          readonly runId: string | null;
        },
      ) => sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count,
          usage_limit_message, usage_limit_thread_id, usage_limit_run_id
        ) VALUES (
          ${taskId}, 'Task', 'Prompt', 1, '{"type":"once"}', 'project-1', '{"type":"root"}',
          '{}', 'full-access', 'default', 'user', 'user',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'succeeded', 1,
          ${usageLimit.message}, ${usageLimit.threadId}, ${usageLimit.runId}
        )
      `;
      // A cleared message means the retry already ran, so the run it named is spent.
      yield* insertTask("task:retried", { message: null, threadId: "thread-1", runId: "run-1" });
      yield* insertTask("task:retried-same-run", {
        message: null,
        threadId: "thread-1",
        runId: "run-1",
      });
      yield* insertTask("task:waiting", { message: "limit", threadId: "thread-2", runId: "run-2" });
      yield* insertTask("task:no-run", { message: null, threadId: "thread-3", runId: null });
      // Without a thread there is no pair to record, but the stray run ID is still cleared.
      yield* insertTask("task:no-thread", { message: null, threadId: null, runId: "run-4" });

      const insertReceipt = (commandId: string, commandType: string, status: string) => sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status,
          command_type
        ) VALUES (
          ${commandId}, 'thread', 'thread-1', '2026-11-01T00:00:00.000Z', 0, ${status},
          ${commandType}
        )
      `;
      const insertEvent = (commandId: string, applicationVersion: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event:${commandId}:${applicationVersion}`}, 'thread', 'thread-1',
          ${applicationVersion}, 'thread.message-sent', '2026-11-01T00:00:00.000Z',
          ${commandId}, 'server', '{}', '{}', ${applicationVersion}
        )
      `;
      yield* insertReceipt("limit-resume:unapplied", "message.dispatch", "accepted");
      yield* insertReceipt("limit-resume:v1-only", "message.dispatch", "accepted");
      yield* insertEvent("limit-resume:v1-only", 1);
      yield* insertReceipt("limit-resume:applied", "message.dispatch", "accepted");
      yield* insertEvent("limit-resume:applied", 2);
      yield* insertReceipt("limit-resume:rejected", "message.dispatch", "rejected");
      yield* insertReceipt("limit-resume:other-type", "thread.create", "accepted");
      yield* insertReceipt("scheduled-task:limit-resume:x", "message.dispatch", "accepted");
      yield* insertReceipt("Limit-resume:case", "message.dispatch", "accepted");

      yield* runMigrations({ toMigrationInclusive: 150 });

      assert.deepStrictEqual(
        yield* sql`
          SELECT thread_id, run_id FROM scheduled_task_consumed_usage_limits
          ORDER BY thread_id, run_id
        `,
        [{ thread_id: "thread-1", run_id: "run-1" }],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT task_id, usage_limit_message, usage_limit_thread_id, usage_limit_run_id
          FROM scheduled_tasks ORDER BY task_id
        `,
        [
          {
            task_id: "task:no-run",
            usage_limit_message: null,
            usage_limit_thread_id: "thread-3",
            usage_limit_run_id: null,
          },
          {
            task_id: "task:no-thread",
            usage_limit_message: null,
            usage_limit_thread_id: null,
            usage_limit_run_id: null,
          },
          {
            task_id: "task:retried",
            usage_limit_message: null,
            usage_limit_thread_id: null,
            usage_limit_run_id: null,
          },
          {
            task_id: "task:retried-same-run",
            usage_limit_message: null,
            usage_limit_thread_id: null,
            usage_limit_run_id: null,
          },
          {
            task_id: "task:waiting",
            usage_limit_message: "limit",
            usage_limit_thread_id: "thread-2",
            usage_limit_run_id: "run-2",
          },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT command_id FROM orchestration_command_receipts ORDER BY command_id`,
        [
          { command_id: "Limit-resume:case" },
          { command_id: "limit-resume:applied" },
          { command_id: "limit-resume:other-type" },
          { command_id: "limit-resume:rejected" },
          { command_id: "scheduled-task:limit-resume:x" },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

const ledger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly migration_id: number;
    readonly name: string;
    readonly created_at: string;
  }>`SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id`;
});

const inferenceColumns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(inference_requests)`;
  return columns.map((column) => column.name);
});

const UPSTREAM_CREATED_AT = "2026-01-01 00:00:00";

/** The shared schema, with the ledger upstream would have recorded for it. */
const seedUpstreamDatabase = Effect.fn("seedUpstreamDatabase")(function* (
  tail: ReadonlyArray<readonly [id: number, name: string]>,
  throughForkId = 143,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: throughForkId });
  yield* sql`DROP TABLE inference_requests`;
  if (tail.some(([id]) => id === 121)) {
    yield* sql`ALTER TABLE agent_feedback ADD COLUMN error_code TEXT`;
    yield* sql`CREATE INDEX agent_feedback_problem_idx ON agent_feedback(subject, created_at)`;
  }
  if (tail.some(([id]) => id === 122)) {
    yield* sql`
      CREATE TABLE workflow_opened_run_receipts (
        workflow TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        PRIMARY KEY (workflow, idempotency_key)
      ) WITHOUT ROWID
    `;
  }
  if (tail.some(([id]) => id === 125)) {
    yield* sql`CREATE INDEX workflow_run_references_key ON workflow_run_references (key)`;
    yield* sql`
      CREATE INDEX workflow_run_references_url ON workflow_run_references (url)
      WHERE url IS NOT NULL
    `;
  }
  if (tail.some(([id]) => id === 127)) yield* Migration152;
  if (tail.some(([id]) => id === 128)) yield* Migration153;
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id > 80`;
  for (const [id, name] of tail) {
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, name, created_at)
      VALUES (${id}, ${name}, ${UPSTREAM_CREATED_AT})
    `;
  }
});

const forkOnlyIds = new Set([81, 82, 125]);
// What an upstream ledger through migration 126 lacks: the fork-only ids, and the fork migrations
// after 146, excluding migrations it already holds under upstream numbers.
const missingAfter126Ids = new Set([
  ...forkOnlyIds,
  ...migrationManifest.flatMap(([id]) =>
    id > 146 && id !== 196 && id !== 197 && id !== 198 ? [id] : [],
  ),
]);
// Through migration 128 it already holds 152 and 153 (upstream 127 and 128), so only earlier fork ids remain.
const missingAfter128Ids = new Set(
  [...missingAfter126Ids].filter((id) => id !== 152 && id !== 153),
);
// Through migration 124 it also lacks 146 and 198 (upstream 126 and 125).
const missingAfter124Ids = new Set([...missingAfter126Ids, 146, 198]);

describe("upstream T3 Code database", () => {
  it.effect.each([
    {
      shape: "from 0.1.13",
      tail: upstreamHistoryTail,
      throughForkId: undefined,
      expected: migrationManifest.filter(([id]) => forkOnlyIds.has(id) || id > 143),
    },
    {
      shape: "through upstream migration 124",
      tail: upstreamThrough124Tail,
      throughForkId: 145,
      expected: migrationManifest.filter(([id]) => missingAfter124Ids.has(id)),
    },
    {
      shape: "through upstream migration 126",
      tail: upstreamThrough126Tail,
      // Upstream 126 already added the columns that fork 146 adds.
      throughForkId: 146,
      expected: migrationManifest.filter(([id]) => missingAfter126Ids.has(id)),
    },
    {
      shape: "through upstream migration 128",
      tail: upstreamThrough128Tail,
      // Upstream 126-128 already applied fork 146, 152 and 153; fork 147-151 still run as missing.
      throughForkId: 146,
      expected: migrationManifest.filter(([id]) => missingAfter128Ids.has(id)),
    },
    {
      shape: "from an older release",
      tail: upstreamHistoryTail.slice(0, 2),
      throughForkId: 104,
      expected: migrationManifest.filter(([id]) => id === 81 || id === 82 || id > 104),
    },
    {
      shape: "numbered past this build",
      tail: upstreamHistoryTail.map(([id, name]) =>
        name === "WorkflowRunSubject" ? ([200, name] as const) : ([id, name] as const),
      ),
      throughForkId: undefined,
      expected: migrationManifest.filter(([id]) => forkOnlyIds.has(id) || id > 143),
    },
  ])("adopts a ledger $shape and runs what it lacks", ({ tail, throughForkId, expected }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstreamDatabase(tail, throughForkId);
      assert.isTrue(yield* hasPendingMigrations());

      assert.deepStrictEqual(yield* runMigrations(), expected);

      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepInclude(yield* ledger, {
        migration_id: 103,
        name: "ProjectionMessageSearchText",
        created_at: UPSTREAM_CREATED_AT,
      });
      if (tail.some(([id]) => id === 125))
        assert.deepInclude(yield* ledger, {
          migration_id: 198,
          name: "WorkflowRunReferenceLookup",
          created_at: UPSTREAM_CREATED_AT,
        });
      // Upstream 126 moves to 146 as recorded, so its column additions are not run a second time.
      if (tail.some(([id]) => id === 126))
        assert.deepInclude(yield* ledger, {
          migration_id: 146,
          name: "ScheduledTaskPendingOutcome",
          created_at: UPSTREAM_CREATED_AT,
        });
      if (tail.some(([id]) => id === 127))
        assert.deepInclude(yield* ledger, {
          migration_id: 152,
          name: "ScheduledRunPromptIndex",
          created_at: UPSTREAM_CREATED_AT,
        });
      if (tail.some(([id]) => id === 128))
        assert.deepInclude(yield* ledger, {
          migration_id: 153,
          name: "RunRestartContinuationIndex",
          created_at: UPSTREAM_CREATED_AT,
        });
      assert.includeMembers(yield* inferenceColumns, ["parent_run_id", "failure_cause"]);
      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the upstream ledger when a missing migration fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstreamDatabase(upstreamThrough124Tail, 145);
      const before = yield* ledger;
      // Fail on the last missing migration so earlier DDL and ledger rows must roll back too.
      yield* sql`
        CREATE TRIGGER fail_adoption BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.migration_id = 195
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;

      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const logger = Logger.make((options) => {
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
        }
      });
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      // Upstream 120 maps to 197 here. Migration 198 is pending after adoption commits.
      const adoptionSteps = [...missingAfter124Ids].filter((id) => id <= 197);
      assert.deepStrictEqual(
        steps.map((step) => [step?.current, step?.total]),
        adoptionSteps.map((_, index) => [index + 1, adoptionSteps.length]),
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* ledger, before);
      assert.deepStrictEqual(yield* inferenceColumns, []);
      yield* sql`DROP TRIGGER fail_adoption`;
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => missingAfter124Ids.has(id)),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    { change: "a migration neither build knows", id: 120, name: "OtherBuildMigration" },
    {
      change: "an upstream-only name at a different id",
      id: 123,
      name: "AgentFeedbackErrorCode",
    },
    { change: "a different shared history", id: 30, name: "SiteLocalMigration" },
    { change: "a newer upstream migration", id: 200, name: "WorkflowRunReferenceSync" },
  ])("still refuses a divergent ledger with $change", ({ id, name }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstreamDatabase(upstreamHistoryTail);
      yield* sql`
        INSERT OR REPLACE INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})
      `;
      const before = yield* ledger;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      const message = String(exit);
      assert.include(message, "would skip required schema migrations");
      assert.include(message, `records migrations this build does not know: ${id}_${name}`);
      assert.include(
        message,
        "They may have been recorded by a different build: an older or newer one, another fork, or an upstream T3 Code release.",
      );
      assert.notInclude(message, "probably written by a different build");
      assert.isBelow(
        message.indexOf("does not know"),
        message.indexOf("would skip required schema migrations"),
      );
      assert.deepStrictEqual(yield* ledger, before);
      assert.deepStrictEqual(yield* inferenceColumns, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves a fork database's recorded rows alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 106 });
      yield* sql`UPDATE effect_sql_migrations SET created_at = ${UPSTREAM_CREATED_AT}`;
      const before = yield* ledger;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 106),
      );

      assert.deepStrictEqual(
        (yield* ledger).filter((row) => row.migration_id <= 106),
        before,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
