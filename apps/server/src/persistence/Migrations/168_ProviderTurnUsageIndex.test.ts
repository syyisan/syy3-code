import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration168 from "./168_ProviderTurnUsageIndex.ts";

const layer = NodeSqliteClient.layer({ filename: ":memory:" });
const INDEX = "orchestration_v2_projection_provider_turns_usage_idx";

const insertTurn = (
  sql: SqlClient.SqlClient,
  id: string,
  providerThreadId: string,
  ordinal: number,
  updatedAt?: string,
) => sql`
  INSERT INTO orchestration_v2_projection_provider_turns (
    provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json
  ) VALUES (
    ${id}, 'thread:main', ${providerThreadId}, ${`node:${id}`}, ${ordinal}, 'completed',
    ${JSON.stringify(updatedAt === undefined ? {} : { tokenUsage: { updatedAt } })}
  )
`;

const indexSql = (sql: SqlClient.SqlClient) =>
  sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}
  `;

it.layer(layer)("168_ProviderTurnUsageIndex", (it) => {
  it.effect("indexes an existing database's token usage without changing its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 167 });
      yield* insertTurn(sql, "turn:old", "provider:a", 1, "2026-12-01T00:00:00.000Z");
      yield* insertTurn(sql, "turn:latest", "provider:a", 2, "2026-12-03T00:00:00.000Z");
      yield* insertTurn(sql, "turn:now", "provider:a", 3, "NOW");
      yield* insertTurn(sql, "turn:no-usage", "provider:a", 4);
      yield* insertTurn(sql, "turn:other", "provider:b", 5, "2026-12-04T00:00:00.000Z");
      const rows = () =>
        sql`SELECT rowid, * FROM orchestration_v2_projection_provider_turns ORDER BY rowid`;
      const stored = yield* rows();
      assert.lengthOf(yield* indexSql(sql), 0);

      yield* runMigrations({ toMigrationInclusive: 168 });

      assert.deepEqual(yield* rows(), stored);
      assert.lengthOf(yield* indexSql(sql), 1);
      assert.deepEqual(
        yield* sql.unsafe(`
          SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns INDEXED BY ${INDEX}
          WHERE provider_thread_id = 'provider:a'
            AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
        `),
        [
          { provider_turn_id: "turn:latest" },
          { provider_turn_id: "turn:old" },
          { provider_turn_id: "turn:now" },
        ],
      );
    }),
  );

  it.effect("makes the same index on a new database and when it runs again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const first = yield* indexSql(sql);
      assert.lengthOf(first, 1);
      yield* Migration168;
      yield* Migration168;
      assert.deepEqual(yield* indexSql(sql), first);
    }),
  );
});
