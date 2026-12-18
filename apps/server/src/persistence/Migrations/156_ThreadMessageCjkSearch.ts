import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  cjkSearchPairs,
  indexedMessageCondition,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

// Each message's rowid, as text, and its pairs: a page binds as one parameter.
const encodePage = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

/**
 * Trigrams cannot find a two-character word, so those searches scanned only the newest
 * messages. Settled messages now store their adjacent CJK letter pairs, and an index over the
 * pairs finds such a word in any message. Messages without CJK text store and index nothing.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN cjk_bigrams TEXT`;

  // As in migration 69: only SQLITE_ERROR means FTS5 lacks these options, and search then scans.
  const created = yield* sql`
    CREATE VIRTUAL TABLE orchestration_v2_message_cjk_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "CJK message search index unavailable; two-character searches will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (!created) return;

  // The backfill writes only cjk_bigrams, which the trigram index does not hold, yet its trigger
  // would compare every message's text. Recreated below, in the migration's own transaction.
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;

  const pageSize = 500;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    // Only text longer in bytes than in characters can hold a CJK letter; the rest is
    // skipped without parsing its JSON.
    const rows = yield* sql<{ readonly cursor: string; readonly text: string }>`
      SELECT CAST(rowid AS TEXT) AS cursor,
             COALESCE(search_text, json_extract(payload_json, '$.text')) AS text
      FROM orchestration_v2_projection_messages
      WHERE message_id > ''
        ${afterRowid === undefined ? sql`` : sql`AND rowid > CAST(${afterRowid} AS INTEGER)`}
        AND streaming = 0
        AND length(CAST(COALESCE(search_text, payload_json) AS BLOB))
          > length(COALESCE(search_text, payload_json))
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    const pairs = rows.flatMap((row) => {
      const found = cjkSearchPairs(row.text);
      return found === null ? [] : [[row.cursor, found] as const];
    });
    if (pairs.length > 0) {
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET cjk_bigrams = json_extract(page.value, '$[1]')
        FROM json_each(${yield* encodePage(pairs)}) AS page
        WHERE orchestration_v2_projection_messages.rowid
          = CAST(json_extract(page.value, '$[0]') AS INTEGER)
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.cursor;
  }

  yield* sql`
    INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
    SELECT messages.rowid, messages.cjk_bigrams
    FROM orchestration_v2_projection_messages AS messages
    WHERE messages.cjk_bigrams IS NOT NULL
      AND ${indexedMessageCondition(sql)}
  `;
  yield* recreateMessageSearchTriggers(sql);
});
