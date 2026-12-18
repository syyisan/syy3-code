import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";
const layer = NodeSqliteClient.layer({ filename: ":memory:" });

const insertMessage = (
  sql: SqlClient.SqlClient,
  messageId: string,
  text: string,
  options: { readonly searchText?: string; readonly streaming?: 1; readonly payload?: string } = {},
) => sql`
  INSERT INTO orchestration_v2_projection_messages (
    message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
  ) VALUES (
    ${messageId}, 'thread:cjk', 'user', ${options.streaming ?? 0}, ${createdAt}, ${createdAt},
    ${options.payload ?? JSON.stringify({ text })}, ${options.searchText ?? null}
  )
`;

const indexed = (
  sql: SqlClient.SqlClient,
  phrase: string,
  index = "orchestration_v2_message_cjk_search",
) =>
  sql<{ readonly message_id: string }>`
    SELECT messages.message_id
    FROM ${sql.literal(index)} AS search
    INNER JOIN orchestration_v2_projection_messages AS messages
      ON messages.rowid = search.rowid
    WHERE ${sql.literal(index)} MATCH ${`"${phrase}"`}
    ORDER BY search.rowid
  `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

it.layer(layer)("156_ThreadMessageCjkSearch", (it) => {
  it.effect("indexes the CJK pairs of messages stored before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 155 });
      yield* insertMessage(sql, "han", "明天部署到生产环境");
      yield* insertMessage(sql, "kana", "がんばって検索します");
      yield* insertMessage(sql, "repeat", "人々の設定");
      yield* insertMessage(sql, "latin", "plain résumé text");
      yield* insertMessage(sql, "readable", "%E8%A8%AD", { searchText: "引用した部署" });
      yield* insertMessage(sql, "streaming", "部署", { streaming: 1 });
      yield* insertMessage(sql, "invalid", "", { payload: "{部署" });
      // Several pages of older-style rows, with a match in the last one.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        SELECT 'page-' || i, 'thread:cjk', 'assistant', 0, ${createdAt}, ${createdAt},
          json_object('text', '画面 ' || i)
        FROM n
      `;
      yield* insertMessage(sql, "last", "最後の狸鍋");

      const withoutPairs = sql`
        SELECT rowid, message_id, role, streaming, payload_json, search_text
        FROM orchestration_v2_projection_messages ORDER BY rowid
      `;
      const before = yield* withoutPairs;
      yield* runMigrations({ toMigrationInclusive: 156 });
      assert.deepEqual(yield* withoutPairs, before);

      assert.deepEqual(yield* indexed(sql, "部署"), ["han", "readable"]);
      assert.deepEqual(yield* indexed(sql, "検索"), ["kana"]);
      assert.deepEqual(yield* indexed(sql, "人々"), ["repeat"]);
      assert.lengthOf(yield* indexed(sql, "画面"), 1200);
      assert.deepEqual(yield* indexed(sql, "狸鍋"), ["last"]);
      assert.deepEqual(
        yield* sql`
          SELECT message_id FROM orchestration_v2_projection_messages
          WHERE cjk_bigrams IS NULL ORDER BY rowid
        `,
        [{ message_id: "latin" }, { message_id: "streaming" }, { message_id: "invalid" }],
      );

      // Both indexes keep following messages written after it.
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = ${JSON.stringify({ text: "heron 検証" })}, cjk_bigrams = '検証'
        WHERE message_id = 'kana'
      `;
      assert.deepEqual(yield* indexed(sql, "検索"), []);
      assert.deepEqual(yield* indexed(sql, "検証"), ["kana"]);
      assert.deepEqual(yield* indexed(sql, "heron", "orchestration_v2_message_search"), ["kana"]);
      assert.deepEqual(yield* indexed(sql, "がんばって", "orchestration_v2_message_search"), []);
    }),
  );
});

it.effect("starts over from an unchanged database when a run stops partway", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 155 });
    yield* insertMessage(sql, "first", "設定を変える");
    yield* insertMessage(sql, "second", "部署に聞く");
    const schema = sql`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`;
    const before = yield* schema;
    yield* sql`
      CREATE TRIGGER stop_backfill AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN new.message_id = 'second' BEGIN SELECT RAISE(ABORT, 'stopped'); END
    `;
    assert.equal(
      (yield* Effect.exit(runMigrations({ toMigrationInclusive: 156 })))._tag,
      "Failure",
    );
    yield* sql`DROP TRIGGER stop_backfill`;
    assert.deepEqual(yield* schema, before);
    assert.deepEqual(yield* sql`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`, [
      { id: 155 },
    ]);

    yield* runMigrations({ toMigrationInclusive: 156 });
    assert.deepEqual(yield* indexed(sql, "設定"), ["first"]);
    assert.deepEqual(yield* indexed(sql, "部署"), ["second"]);
  }).pipe(Effect.provide(layer)),
);
