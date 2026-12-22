import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";
const layer = NodeSqliteClient.layer({ filename: ":memory:" });

const insertThread = (sql: SqlClient.SqlClient, threadId: string, payload: object) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    created_at, updated_at, payload_json
  ) VALUES (
    ${threadId}, 'project:1', ${threadId}, 'codex', 'full-access', 'default', ${at}, ${at},
    ${JSON.stringify(payload)}
  )
`;

const insertMessage = (
  sql: SqlClient.SqlClient,
  messageId: string,
  threadId: string,
  text: string,
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${messageId}, ${threadId}, 'user', 0, ${at}, ${at}, ${JSON.stringify({ text })})
  `;

const indexed =
  (sql: SqlClient.SqlClient, index: "message_search" | "message_cjk_search") => (phrase: string) =>
    sql<{ readonly message_id: string }>`
      SELECT messages.message_id
      FROM ${sql.literal(`orchestration_v2_${index}`)} AS search
      INNER JOIN orchestration_v2_projection_messages AS messages ON messages.rowid = search.rowid
      WHERE ${sql.literal(`orchestration_v2_${index}`)} MATCH ${`"${phrase}"`}
      ORDER BY search.rowid
    `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

const searchTriggers = (sql: SqlClient.SqlClient) => sql`
  SELECT name, sql FROM sqlite_master
  WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%' ORDER BY name
`;

// Upstream's exclude triggers, cut down to the one condition this test changes.
const upstreamThreadTrigger = (sql: SqlClient.SqlClient, index: string) =>
  sql.unsafe(`
    CREATE TRIGGER orchestration_v2_${index}_thread_exclude
    AFTER UPDATE ON orchestration_v2_projection_threads
    WHEN old.archived_at IS NULL AND new.archived_at IS NOT NULL
    BEGIN
      DELETE FROM orchestration_v2_${index} WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_messages WHERE thread_id = new.thread_id
      );
    END
  `);

it.effect("rebuilds the search data an upstream database arrives with", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const trigrams = indexed(sql, "message_search");
    const pairs = indexed(sql, "message_cjk_search");
    yield* runMigrations({ toMigrationInclusive: 158 });
    const forkTriggers = yield* searchTriggers(sql);
    yield* insertThread(sql, "thread:main", {});
    yield* insertThread(sql, "thread:delegated", { delegatedFrom: { threadId: "thread:far" } });
    yield* insertThread(sql, "thread:subagent", { lineage: { relationshipToParent: "subagent" } });
    yield* insertMessage(sql, "main", "thread:main", "人々の設定 lighthouse");
    yield* insertMessage(sql, "delegated", "thread:delegated", "灯台の〆切 lighthouse");
    yield* insertMessage(sql, "subagent", "thread:subagent", "設定 lighthouse");

    // As upstream leaves them: no delegated thread in either index, and pairs without 々 and 〆.
    yield* sql`
      DELETE FROM orchestration_v2_message_search WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_messages WHERE thread_id = 'thread:delegated'
      )
    `;
    yield* sql`DROP TRIGGER orchestration_v2_message_cjk_search_update`;
    yield* sql`INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search) VALUES ('delete-all')`;
    yield* sql`
      UPDATE orchestration_v2_projection_messages SET cjk_bigrams = 'の設 設定'
      WHERE message_id = 'main'
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_messages SET cjk_bigrams = '灯台 台の'
      WHERE message_id = 'delegated'
    `;
    yield* sql`
      INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
      SELECT rowid, cjk_bigrams FROM orchestration_v2_projection_messages WHERE message_id = 'main'
    `;
    yield* upstreamThreadTrigger(sql, "message_search");
    yield* upstreamThreadTrigger(sql, "message_cjk_search");
    assert.deepEqual(yield* trigrams("lighthouse"), ["main"]);
    assert.deepEqual(yield* pairs("人々"), []);

    yield* runMigrations({ toMigrationInclusive: 159 });

    assert.deepEqual(yield* searchTriggers(sql), forkTriggers);
    assert.deepEqual(yield* trigrams("lighthouse"), ["main", "delegated"]);
    assert.deepEqual(yield* pairs("人々"), ["main"]);
    assert.deepEqual(yield* pairs("〆切"), ["delegated"]);
    assert.deepEqual(yield* pairs("設定"), ["main"]);
    // Search filters archived threads when it reads; the indexes keep their messages.
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
      WHERE thread_id = 'thread:main'
    `;
    assert.deepEqual(yield* trigrams("lighthouse"), ["main", "delegated"]);
    assert.deepEqual(yield* pairs("人々"), ["main"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves the indexes of a database this fork wrote as they are", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const trigrams = indexed(sql, "message_search");
    yield* runMigrations({ toMigrationInclusive: 158 });
    yield* insertThread(sql, "thread:main", {});
    yield* insertMessage(sql, "kept", "thread:main", "the lighthouse");
    yield* insertMessage(sql, "removed", "thread:main", "another lighthouse");
    // A rebuild would bring this entry back.
    yield* sql`
      DELETE FROM orchestration_v2_message_search WHERE rowid = (
        SELECT rowid FROM orchestration_v2_projection_messages WHERE message_id = 'removed'
      )
    `;
    const triggers = yield* searchTriggers(sql);

    yield* runMigrations({ toMigrationInclusive: 159 });

    assert.deepEqual(yield* trigrams("lighthouse"), ["kept"]);
    assert.deepEqual(yield* searchTriggers(sql), triggers);
  }).pipe(Effect.provide(layer)),
);
