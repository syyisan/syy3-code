import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as OrchestrationEventStore from "../OrchestrationEventStore.ts";
import Migration199 from "./199_FewerEventIndexWrites.ts";

const layerDatabase = NodeSqliteClient.layer({ filename: ":memory:" });
const at = "2026-01-01T00:00:00.000Z";

const insertEvent = (thread: string, version: number, commandId: string | null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
        application_event_version
      ) VALUES (
        ${`${thread}:${version}`}, 'thread', ${thread}, ${version}, 'thread.settled', ${at},
        ${commandId}, NULL, NULL, 'server', '{}', '{}', 2
      )
    `,
  );

const eventIndexes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly partial: number }>`
    SELECT name, partial FROM pragma_index_list('orchestration_events') ORDER BY name
  `;
  return new Map(rows.map((row) => [row.name, row.partial]));
});

/** The plans of the statements `read` runs over the event store. */
const eventPlans = Effect.fnUntraced(function* <E, R>(read: Effect.Effect<unknown, E, R>) {
  const sql = yield* SqlClient.SqlClient;
  const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
  // The rows are only as complete as the plans need, so decoding them can fail.
  yield* read.pipe(
    Effect.ignore,
    Effect.provideService(Statement.CurrentTransformer, (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("orchestration_events")) statements.push(compiled);
      return Effect.succeed(statement);
    }),
  );
  return yield* Effect.forEach(statements, ([query, params]) =>
    Effect.map(sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params), (rows) => ({
      query,
      plan: rows.map((row) => row.detail).join("\n"),
    })),
  );
});

it.effect("replaces the event indexes, also where the partial one is already there", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 198 });
    yield* insertEvent("a", 1, "command:a");
    yield* insertEvent("a", 2, null);
    const before = yield* eventIndexes;
    assert.equal(before.get("idx_orch_events_command_id"), 0);
    assert.isTrue(before.has("idx_orch_events_stream_sequence"));

    yield* runMigrations({ toMigrationInclusive: 199 });
    const after = yield* eventIndexes;
    assert.equal(after.get("idx_orch_events_command_id"), 1);
    assert.isFalse(after.has("idx_orch_events_stream_sequence"));
    yield* Migration199;
    assert.deepEqual(yield* eventIndexes, after);
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("event reads and pruning seek the indexes that remain", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    for (const [thread, version] of [
      ["a", 1],
      ["b", 1],
      ["a", 2],
      ["b", 2],
    ] as const) {
      yield* insertEvent(thread, version, `command:${thread}:${version}`);
    }
    yield* Effect.gen(function* () {
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const byCommand = yield* eventPlans(
        Stream.runCollect(events.readAgentEvents({ commandId: CommandId.make("command:a:1") })),
      );
      assert.lengthOf(byCommand, 1);
      assert.include(byCommand[0]!.plan, "idx_orch_events_command_id (command_id=?");
      const byThread = yield* eventPlans(
        Stream.runCollect(events.readAgentEvents({ threadId: ThreadId.make("a") })),
      );
      assert.lengthOf(byThread, 1);
      assert.include(
        byThread[0]!.plan,
        "idx_orchestration_events_agent_stream_sequence (stream_id=? AND sequence>?",
      );
      assert.notInclude(byThread[0]!.plan, "TEMP B-TREE");

      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      // A mark this old makes the pass prune through it.
      for (const name of ["thread-projections", "event-log-prune-mark"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${name}, 1, 4, '1969-12-01T00:00:00.000Z')
          ON CONFLICT(projection_name) DO UPDATE SET
            last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
        `;
      }
      const pruning = yield* eventPlans(maintenance.pruneEventStore());
      const heads = pruning.find(({ query }) => query.includes("WITH RECURSIVE heads"));
      const pages = pruning.find(({ query }) => query.includes("AS prunable"));
      assert.isDefined(heads);
      assert.isDefined(pages);
      for (const { plan } of [heads, pages]) {
        assert.include(plan, "idx_orch_events_stream_version (aggregate_kind=? AND stream_id");
        assert.notMatch(plan, /TEMP B-TREE FOR (?:LAST TERM OF )?ORDER BY\n.*SCAN orchestration/);
      }
      // The newest event of each stream stays.
      assert.deepEqual(yield* sql`SELECT event_id FROM orchestration_events ORDER BY sequence`, [
        { event_id: "a:2" },
        { event_id: "b:2" },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          OrchestrationEventStore.layer,
          ProjectionMaintenance.layer.pipe(
            Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(layerDatabase)),
);
