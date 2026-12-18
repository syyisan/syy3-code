import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import { fillMessageCjkSearch } from "../../orchestration-v2/messageSearchIndex.ts";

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

  yield* fillMessageCjkSearch(sql);
});
