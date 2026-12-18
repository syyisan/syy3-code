import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// SQLite's ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(`
  CASE
    WHEN NOT json_valid(${row}.payload_json) THEN NULL
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
    ELSE json_extract(${row}.payload_json, '$.text')
  END COLLATE BINARY <> '${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`);

/**
 * Exclude attachment placeholders, generated notices and subagent threads. ACP subagents
 * rewrite their finished answer while it streams.
 * Migration triggers, backfill, rebuild and scans share this predicate; `row` may be `new`.
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql`
  ${sql.literal(`
  ${row}.streaming = 0
  AND json_valid(${row}.payload_json)
  AND (
    ${row}.role = 'assistant'
    OR (
      ${row}.role = 'user'
      AND COALESCE(json_extract(${row}.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS subagent_threads
    WHERE subagent_threads.thread_id = ${row}.thread_id
      AND json_valid(subagent_threads.payload_json)
      AND json_extract(subagent_threads.payload_json, '$.lineage.relationshipToParent') = 'subagent'
  )
`)}
  AND ${nonPlaceholderMessageCondition(sql, row)}
`;

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed.
const LINK_LABEL = /(!?\[)([^\]\n]*)(\]\([^)\s]*\))/g;

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string) => {
  const readable = assistantCitationsToPlainText(text).replace(
    LINK_LABEL,
    (_link, open: string, label: string, close: string) =>
      open + label.replace(/\\([*_])/g, "$1") + close,
  );
  return readable === text ? null : readable;
};

/** A message's text as it reads, for thread search. */
export const messageSearchText = (sql: SqlClient.SqlClient) =>
  sql.literal(readableText("messages"));

/** What the index stores for a message, so a scan matches the folded query as the index does. */
export const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * A message's stored text with apostrophes folded, what the index held before
 * migration 81. Migration 69's backfill uses it. `payload` is the message's
 * JSON column.
 */
export const indexedMessageText = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(foldApostrophes(`json_extract(${payload}, '$.text')`));

// What the index stores: a message's readable text with apostrophes folded.
// Migrations 69 and 74 create the triggers before migration 81 adds
// search_text, and `t3 doctor` can rebuild a database that has not migrated,
// so those fall back to the stored text.
const indexedText = Effect.fn("MessageSearchIndex.indexedText")(function* (
  sql: SqlClient.SqlClient,
) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `;
  return column.length > 0
    ? (row: string) => foldedMessageSearchText(sql, row)
    : (row: string) => indexedMessageText(sql, `${row}.payload_json`);
});

// Hiragana, Katakana, Han (with 々, 〆 and 〇) and Hangul letters, without the marks and
// punctuation in their blocks that the pair index's tokenizer would split a pair on.
const CJK_LETTER =
  "\\u3005-\\u3007\\u3041-\\u3096\\u309d-\\u309f\\u30a1-\\u30fa\\u30fc-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff";
const CJK_WORD = new RegExp(`^[${CJK_LETTER}]{2,}$`);
const CJK_PAIRS = new RegExp(`(?=([${CJK_LETTER}]{2}))`, "g");
// Decomposed Hangul starts at U+1100; nothing below it is or composes to a CJK letter.
const MAY_HOLD_CJK = /[\u1100-\uffff]/;

/** Whether `token` is made of the letters the CJK pair index holds, so its pairs can be looked up. */
export const isCjkWord = (token: string) => CJK_WORD.test(token);

/**
 * Every two adjacent CJK letters of `text`, each once and space-separated, or null when it has
 * none. Trigrams cannot find a two-character word, which is a common one in these scripts, so
 * the pair index holds these instead. Queries are NFC, so the text is read that way too.
 */
export const cjkSearchPairs = (text: string): string | null => {
  if (!MAY_HOLD_CJK.test(text)) return null;
  const pairs = new Set(Array.from(text.normalize("NFC").matchAll(CJK_PAIRS), (found) => found[1]));
  return pairs.size === 0 ? null : Array.from(pairs).join(" ");
};

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const text = yield* indexedText(sql);
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${indexedMessageCondition(sql, "new")}
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    // Streaming deltas rewrite the row many times a second; skip them until the
    // message settles. Upserts rewrite every column, so re-index only when what
    // the index stores changed; migration 81's backfill writes only search_text.
    // Deleting a rowid the index never held is a no-op.
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR ${text("old")} IS NOT ${text("new")}
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, ${text("new")}
        WHERE ${indexedMessageCondition(sql, "new")}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END
    `;
  },
);

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Keeps the CJK pair index in step with settled messages' cjk_bigrams, under the same
 * conditions as the trigram index. Messages without CJK text never touch it.
 */
const createMessageCjkSearchTriggers = Effect.fn("MessageSearchIndex.createCjkTriggers")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_insert`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_cjk_search_delete`;
  yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN new.cjk_bigrams IS NOT NULL AND ${indexedMessageCondition(sql, "new")}
      BEGIN
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        VALUES (new.rowid, new.cjk_bigrams);
      END
    `;
  yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.cjk_bigrams IS NOT NULL OR new.cjk_bigrams IS NOT NULL)
        AND (
          old.cjk_bigrams IS NOT new.cjk_bigrams
          OR old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid = old.rowid AND old.cjk_bigrams IS NOT NULL;
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT new.rowid, new.cjk_bigrams
        WHERE new.cjk_bigrams IS NOT NULL AND ${indexedMessageCondition(sql, "new")};
      END
    `;
  yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.cjk_bigrams IS NOT NULL
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search WHERE rowid = old.rowid;
      END
    `;
});

/** Replaces the search triggers with their current definition, for each index that exists. */
export const recreateMessageSearchTriggers = Effect.fn("MessageSearchIndex.recreateTriggers")(
  function* (sql: SqlClient.SqlClient) {
    if (yield* hasTable(sql, "orchestration_v2_message_search")) {
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
      yield* createMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_message_cjk_search")) {
      yield* createMessageCjkSearchTriggers(sql);
    }
  },
);

/**
 * Refills the search indexes from the messages table. They are keyed by
 * message rowid, so anything that may renumber or copy rows (VACUUM, a dev
 * database copy) rebuilds them instead of trusting them. Databases from before
 * the migration that adds one, or on an SQLite without FTS5 support for it, lack it.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  const text = (yield* hasTable(sql, "orchestration_v2_message_search"))
    ? yield* indexedText(sql)
    : null;
  const hasCjkIndex = yield* hasTable(sql, "orchestration_v2_message_cjk_search");
  // One transaction: an interrupt between clear and refill would leave an
  // empty index that nothing repairs, since search only checks the table exists.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (text !== null) {
        yield* sql`
          INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
          VALUES ('delete-all')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_message_search (rowid, text)
          SELECT messages.rowid, ${text("messages")}
          FROM orchestration_v2_projection_messages AS messages
          WHERE ${indexedMessageCondition(sql)}
            AND json_extract(messages.payload_json, '$.text') IS NOT NULL
        `;
      }
      if (hasCjkIndex) {
        yield* sql`
          INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
          VALUES ('delete-all')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
          SELECT messages.rowid, messages.cjk_bigrams
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.cjk_bigrams IS NOT NULL
            AND ${indexedMessageCondition(sql)}
        `;
      }
    }),
  );
});
