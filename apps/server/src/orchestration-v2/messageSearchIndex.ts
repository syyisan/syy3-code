import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { visitMarkdownLines } from "@t3tools/shared/markdownLines";
import { inlineCodeRanges, markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import { CJK_LETTERS, INDEX_DROPPED_ACCENTS } from "@t3tools/shared/paletteSearch";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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

// The threads searchableThreadCondition leaves out. The triggers compare a row before and after an
// update, so every term is true or false, never NULL.
const excludedThreadSql = (alias: string) => `(
  ${alias}.deleted_at IS NOT NULL
  OR ${alias}.archived_at IS NOT NULL
  OR (
    json_valid(${alias}.payload_json) IS 1
    AND (
      json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(${alias}.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(${alias}.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(${alias}.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)`;

/**
 * Threads thread search lists: not archived, deleted, a subagent, side chat or workflow step,
 * delegated from another environment, or moved to one. All but the last term repeat the active
 * shell index's expressions, so SQLite can read them from the index.
 */
export const searchableThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  sql.literal(`(
  ${alias}.deleted_at IS NULL
  AND ${alias}.archived_at IS NULL
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') END) IS NOT 'subagent'
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.sideChat') END) IS NOT 1
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.workflowStep') END) IS NOT 1
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.delegatedFrom.environmentId') END) IS NULL
  AND (CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.handoff.state') END) IS NOT 'departed'
)`);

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

/**
 * indexedMessageCondition that also leaves out the threads search never lists, once the triggers
 * that put such a thread back exist. An older build can go on using a database without them after
 * `t3 doctor` rebuilt it, so its index keeps archived threads.
 */
const indexedNow = Effect.fn("MessageSearchIndex.indexedNow")(function* (sql: SqlClient.SqlClient) {
  const triggers = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name IN (
      'orchestration_v2_message_search_thread_include',
      'orchestration_v2_message_cjk_search_thread_include'
    )
  `;
  return (row = "messages") =>
    triggers.length === 0
      ? indexedMessageCondition(sql, row)
      : sql`${indexedMessageCondition(sql, row)} AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
          WHERE excluded_threads.thread_id = ${sql.literal(`${row}.thread_id`)}
            AND ${sql.literal(excludedThreadSql("excluded_threads"))}
        )`;
});

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed. As CommonMark allows, a label
// may hold balanced brackets or nested images, an address balanced or escaped parentheses, or spaces
// inside <...> (as file citations and image embeds write it), and either address may carry a "title".
const ESCAPE = /\\([!-/:-@[-`{-~])|&#9([13]);/y;
const DRIVE_PATH = /(?<!\w)[A-Za-z]:[\\/]\S*/y;

const indexLineBackticks = (text: string, start: number, limit: number) => {
  const runs = new Map<number, number[]>();
  let j = start;
  while (j < limit) {
    j = text.indexOf("`", j);
    if (j === -1 || j >= limit) break;
    let end = j + 1;
    while (end < limit && text[end] === "`") end += 1;
    const len = end - j;
    const list = runs.get(len);
    if (list) list.push(j);
    else runs.set(len, [j]);
    j = end;
  }
  return runs;
};

const decodeSearchText = (base: string) => {
  if (
    !base.includes("\\") &&
    !base.includes("&#9") &&
    (!base.includes("[") || !base.includes("]("))
  ) {
    return { plain: base, stored: null };
  }

  // Quoted passages and comments are plain text, even when they contain Markdown escapes.
  const literals = new Map<number, { end: number; replacement?: string }>();
  for (const { start, end, citation } of collectAssistantCitations(base)) {
    const comment = citation.comment === undefined ? "" : `\nComment: ${citation.comment}`;
    literals.set(start, { end, replacement: citation.text + comment });
  }
  if (/ {4}|\t|```|~~~/.test(base)) {
    visitMarkdownLines(base.replace(/\r(?!\n)/g, "\n"), (line, start, code) => {
      if (code) literals.set(start, { end: start + line.length });
    });
  }

  // Scan raw Markdown for delimiters. Decode only the prose we emit so escapes in
  // code stay literal and decoded brackets never become link syntax.
  const tokens: string[] = [];
  const stack: Array<{ open: "[" | "!["; tokenIndex: number; active: boolean }> = [];
  const activeLinks: Array<{ active: boolean }> = [];
  const backtickCursors = new Map<number, number>();
  let lineBackticks: Map<number, number[]> | null = null;
  let codeRanges: ReadonlyMap<number, number> | undefined;
  let codeEnd = 0;
  let scanDestination: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  let nextLf = -2;
  let nextCr = -2;
  let driveEnd = 0;
  let sliceStart = 0;

  const flushRaw = (end: number) => {
    if (end > sliceStart) tokens.push(base.slice(sliceStart, end));
  };

  const currentLineEnd = (from: number) => {
    if (nextLf === -2 || (nextLf !== -1 && nextLf < from)) {
      nextLf = base.indexOf("\n", from);
    }
    if (nextCr === -2 || (nextCr !== -1 && nextCr < from)) {
      nextCr = base.indexOf("\r", from);
    }
    if (nextLf === -1) return nextCr === -1 ? base.length : nextCr;
    return nextCr === -1 || nextLf < nextCr ? nextLf : nextCr;
  };

  for (let i = 0; i < base.length;) {
    const ch = base[i]!;
    const literal = literals.get(i);
    if (literal) {
      if (literal.replacement !== undefined) {
        flushRaw(i);
        tokens.push(literal.replacement);
        sliceStart = literal.end;
      }
      i = literal.end;
      continue;
    }
    // Code keeps its escapes and brackets; only a quote in it is replaced, above.
    if (i < codeEnd && ch !== "\n" && ch !== "\r") {
      i += 1;
      continue;
    }
    // Keep drive paths intact across brackets, as in C:\logs[old]\.t3.
    if (ch === ":" && i > 0 && i >= driveEnd) {
      DRIVE_PATH.lastIndex = i - 1;
      if (DRIVE_PATH.test(base)) driveEnd = DRIVE_PATH.lastIndex;
    }
    if ((ch === "\\" && i >= driveEnd) || ch === "&") {
      ESCAPE.lastIndex = i;
      const escape = ESCAPE.exec(base);
      if (escape) {
        flushRaw(i);
        tokens.push(escape[1] ?? (escape[2] === "1" ? "[" : "]"));
        i = ESCAPE.lastIndex;
        sliceStart = i;
        continue;
      }
    }
    if (ch === "\n" || ch === "\r") {
      stack.length = 0;
      activeLinks.length = 0;
      lineBackticks = null;
      backtickCursors.clear();
      i += 1;
      continue;
    }
    if (ch === "`") {
      let openEnd = i + 1;
      while (openEnd < base.length && base[openEnd] === "`") openEnd += 1;
      const ticks = openEnd - i;
      if (lineBackticks === null) {
        lineBackticks = indexLineBackticks(base, openEnd, currentLineEnd(openEnd));
      }
      const positions = lineBackticks.get(ticks);
      let end: number | undefined;
      if (positions !== undefined) {
        let cursor = backtickCursors.get(ticks) ?? 0;
        while (cursor < positions.length && positions[cursor]! < openEnd) cursor += 1;
        if (cursor < positions.length) {
          end = positions[cursor]! + ticks;
          cursor += 1;
        }
        backtickCursors.set(ticks, cursor);
      }
      // Few messages leave a backtick open at the end of its line, so only they pay for this scan.
      codeEnd = end ?? (codeRanges ??= inlineCodeRanges(base)).get(i) ?? 0;
      i = openEnd;
      continue;
    }
    if (ch === "[" || (ch === "!" && base[i + 1] === "[")) {
      const open = ch === "[" ? "[" : "![";
      flushRaw(i);
      const frame: { open: "[" | "!["; tokenIndex: number; active: boolean } = {
        open,
        tokenIndex: tokens.length,
        active: true,
      };
      stack.push(frame);
      if (open === "[") activeLinks.push(frame);
      tokens.push(open);
      i += open.length;
      sliceStart = i;
      continue;
    }
    if (ch === "]" && stack.length > 0) {
      flushRaw(i);
      const frame = stack.pop()!;
      if (frame.open === "[" && frame.active) activeLinks.pop();
      const destination =
        frame.active && base[i + 1] === "("
          ? (scanDestination ??= markdownLinkDestinationScanner(base))(i + 1)
          : null;
      if (
        destination !== null &&
        destination.end <= currentLineEnd(i + 1) &&
        (base[destination.hrefStart] !== "<" ||
          base.slice(destination.hrefStart, destination.hrefEnd) === "<>")
      ) {
        tokens[frame.tokenIndex] = "";
        if (frame.open === "[") {
          for (const ancestor of activeLinks) ancestor.active = false;
          activeLinks.length = 0;
        }
        i = destination.end;
        sliceStart = i;
        continue;
      }
      tokens.push("]");
      i += 1;
      sliceStart = i;
      continue;
    }
    i += 1;
  }

  flushRaw(base.length);
  const plain = tokens.join("");
  return { plain, stored: plain === base ? null : plain };
};

/**
 * What search_text holds for a message: its text as it reads, a quote's
 * percent-encoded link replaced by its words and comment. NULL when that is
 * the stored text, so most messages store nothing extra.
 */
export const readableSearchText = (text: string) => decodeSearchText(text).stored;

/** A message's text as it reads, for thread search. */
export const plainSearchText = (text: string) => decodeSearchText(text).plain;

/** The search columns a settled message stores. Writes and the refresh of older messages share it. */
export const messageSearchColumns = (text: string) => {
  const searchText = readableSearchText(text);
  return { searchText, cjkBigrams: cjkSearchPairs(searchText ?? text) };
};

/** What the index stores for a message, so a scan matches the folded query as the index does. */
const foldedMessageSearchText = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(foldApostrophes(readableText(row)));

/**
 * The folded text without the separate accents the index drops, so a scan's substring
 * filters read "resume" in "re\u0301sume\u0301" as the index does.
 */
export const unaccentedMessageSearchText = (sql: SqlClient.SqlClient) => {
  const text = foldApostrophes(readableText("messages"));
  const stripped = Array.from(INDEX_DROPPED_ACCENTS).reduce(
    (inner, accent) => `replace(${inner}, '${accent}', '')`,
    text,
  );
  // Each dropped accent is U+0300-U+0331, whose UTF-8 starts with byte 0xCC: a byte search
  // skips the slow character-class scan for messages that cannot hold one.
  return sql.literal(
    `CASE WHEN instr(CAST(${text} AS BLOB), x'cc') > 0 AND ${text} GLOB '*[${INDEX_DROPPED_ACCENTS}]*' THEN ${stripped} ELSE ${text} END`,
  );
};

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

const CJK_WORD = new RegExp(`^[${CJK_LETTERS}]{2,}$`, "u");
const CJK_RUNS = new RegExp(`[${CJK_LETTERS}]{2,}`, "gu");
// Decomposed Hangul starts at U+1100; nothing below it is or composes to a CJK letter.
const MAY_HOLD_CJK = /[\u1100-\uffff]/;

/** Whether `token` is made of the letters the CJK pair index holds, so its pairs can be looked up. */
export const isCjkWord = (token: string) => CJK_WORD.test(token);

/**
 * Every two adjacent CJK letters of `text`, each once and space-separated, or null when it has
 * none. Trigrams cannot find a two-character word, which is a common one in these scripts, so
 * the pair index holds these instead. Queries are NFC, so the text is read that way too.
 */
const cjkSearchPairs = (text: string): string | null => {
  if (!MAY_HOLD_CJK.test(text)) return null;
  const seen = new Set<number>();
  const pairs: string[] = [];
  // The regex skips non-CJK text natively; only letters inside a run are read one by one.
  for (const [run] of text.normalize("NFC").matchAll(CJK_RUNS)) {
    let previous = run.codePointAt(0)!;
    let start = 0;
    let at = previous > 0xffff ? 2 : 1;
    while (at < run.length) {
      const letter = run.codePointAt(at)!;
      const end = at + (letter > 0xffff ? 2 : 1);
      const key = previous * 0x200000 + letter;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push(run.slice(start, end));
      }
      previous = letter;
      start = at;
      at = end;
    }
  }
  return pairs.length === 0 ? null : pairs.join(" ");
};

export const createMessageSearchTriggers = Effect.fn("MessageSearchIndex.createTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const text = yield* indexedText(sql);
    const indexed = yield* indexedNow(sql);
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN ${indexed("new")}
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
        WHERE ${indexed("new")}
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

/**
 * Takes a thread's messages out of the indexes when search stops listing it, and puts them back
 * when it lists it again. Only migration 178 and later ones create these: migration 159 takes a
 * thread trigger as the mark of a database upstream wrote.
 */
export const recreateMessageSearchThreadTriggers = Effect.fn(
  "MessageSearchIndex.recreateThreadTriggers",
)(function* (sql: SqlClient.SqlClient) {
  const text = yield* indexedText(sql);
  for (const [index, stored, isStored] of [
    [
      "orchestration_v2_message_search",
      text("messages"),
      sql.literal("json_extract(messages.payload_json, '$.text') IS NOT NULL"),
    ],
    [
      "orchestration_v2_message_cjk_search",
      sql.literal("messages.cjk_bigrams"),
      sql.literal("messages.cjk_bigrams IS NOT NULL"),
    ],
  ] as const) {
    yield* sql`DROP TRIGGER IF EXISTS main.${sql.literal(`${index}_thread_exclude`)}`;
    yield* sql`DROP TRIGGER IF EXISTS main.${sql.literal(`${index}_thread_include`)}`;
    if (!(yield* hasTable(sql, index))) continue;
    const table = sql.literal(index);
    const before = sql.literal(excludedThreadSql("old"));
    const after = sql.literal(excludedThreadSql("new"));
    // Naming the columns keeps a touch of updated_at alone from running the conditions.
    yield* sql`
      CREATE TRIGGER ${sql.literal(`${index}_thread_exclude`)}
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN ${after} AND NOT ${before}
      BEGIN
        DELETE FROM ${table} WHERE rowid IN (
          SELECT messages.rowid FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id AND messages.streaming = 0
        );
      END
    `;
    // A message search never took out, as in a database from before migration 178, is still indexed.
    yield* sql`
      CREATE TRIGGER ${sql.literal(`${index}_thread_include`)}
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
      WHEN ${before} AND NOT ${after}
      BEGIN
        DELETE FROM ${table} WHERE rowid IN (
          SELECT messages.rowid FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id AND messages.streaming = 0
        );
        INSERT INTO ${table} (rowid, text)
        SELECT messages.rowid, ${stored}
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND ${indexedMessageCondition(sql)}
          AND ${isStored};
      END
    `;
  }
});

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Keeps the CJK pair index in step with settled messages' cjk_bigrams, under the same
 * conditions as the trigram index. Messages without CJK text never touch it.
 */
const createMessageCjkSearchTriggers = Effect.fn("MessageSearchIndex.createCjkTriggers")(function* (
  sql: SqlClient.SqlClient,
) {
  const indexed = yield* indexedNow(sql);
  yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_cjk_search_insert`;
  yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_cjk_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_cjk_search_delete`;
  yield* sql`
      CREATE TRIGGER orchestration_v2_message_cjk_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN new.cjk_bigrams IS NOT NULL AND ${indexed("new")}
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
        WHERE new.cjk_bigrams IS NOT NULL AND ${indexed("new")};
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
      yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_search_delete`;
      yield* createMessageSearchTriggers(sql);
    }
    if (yield* hasTable(sql, "orchestration_v2_message_cjk_search")) {
      yield* createMessageCjkSearchTriggers(sql);
    }
  },
);

// Each message's rowid, as text, and its pairs: a page binds as one parameter.
const encodePairsPage = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)]))),
);

/**
 * Recomputes cjk_bigrams where a settled message's text reads differently, as a build from before
 * migration 156 leaves it, then refills the pair index. Runs in the caller's transaction.
 */
export const fillMessageCjkSearch = Effect.fn("MessageSearchIndex.fillCjk")(function* (
  sql: SqlClient.SqlClient,
) {
  // The index is refilled below, and the trigram trigger would compare the text of every message
  // written here although its index holds no pairs. Both are recreated at the end. Without
  // `main.`, a trigger already gone there would resolve to a dev copy's attached source.
  yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS main.orchestration_v2_message_cjk_search_update`;

  const indexed = yield* indexedNow(sql);
  const pageSize = 500;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    // Only text longer in bytes than in characters can hold a CJK letter; the rest is
    // skipped without parsing its JSON, unless it has pairs to clear.
    const rows = yield* sql<{
      readonly cursor: string;
      readonly text: string;
      readonly stored: string | null;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor,
             COALESCE(search_text, json_extract(payload_json, '$.text')) AS text,
             cjk_bigrams AS stored
      FROM orchestration_v2_projection_messages
      WHERE message_id > ''
        ${afterRowid === undefined ? sql`` : sql`AND rowid > CAST(${afterRowid} AS INTEGER)`}
        AND streaming = 0
        AND (
          cjk_bigrams IS NOT NULL
          OR length(CAST(COALESCE(search_text, payload_json) AS BLOB))
            > length(COALESCE(search_text, payload_json))
        )
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    const changed = rows.flatMap((row) => {
      const pairs = cjkSearchPairs(row.text);
      return pairs === row.stored ? [] : [[row.cursor, pairs] as const];
    });
    if (changed.length > 0) {
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET cjk_bigrams = json_extract(page.value, '$[1]')
        FROM json_each(${yield* encodePairsPage(changed)}) AS page
        WHERE orchestration_v2_projection_messages.rowid
          = CAST(json_extract(page.value, '$[0]') AS INTEGER)
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.cursor;
  }

  yield* sql`
    INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
    VALUES ('delete-all')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
    SELECT messages.rowid, messages.cjk_bigrams
    FROM orchestration_v2_projection_messages AS messages
    WHERE messages.cjk_bigrams IS NOT NULL
      AND ${indexed()}
  `;
  yield* recreateMessageSearchTriggers(sql);
});

// The messages whose stored search text may predate this build: rowids through last_sequence. The
// refresh works down from the newest, so this one number is its progress. No row: all are current.
const REFRESH_PENDING = "message-search-refresh-through";

/** The highest message rowid whose stored search text may be out of date, or 0. */
export const pendingMessageSearchRefresh = (sql: SqlClient.SqlClient) =>
  sql<{ readonly through: number }>`
    SELECT last_sequence AS through FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${REFRESH_PENDING}
  `.pipe(Effect.map((rows) => rows[0]?.through ?? 0));

const setPendingMessageSearchRefresh = (sql: SqlClient.SqlClient, through: number) =>
  through <= 0
    ? sql`DELETE FROM orchestration_v2_projection_metadata WHERE projection_name = ${REFRESH_PENDING}`
    : sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${REFRESH_PENDING}, 2, ${through}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;

/** Has every message stored so far read again by the refresh, which search does not wait for. */
export const requestMessageSearchRefresh = Effect.fn("MessageSearchIndex.requestRefresh")(
  function* (sql: SqlClient.SqlClient) {
    const [newest] = yield* sql<{ readonly rowid: number | null }>`
      SELECT max(rowid) AS rowid FROM orchestration_v2_projection_messages
    `;
    yield* setPendingMessageSearchRefresh(sql, newest?.rowid ?? 0);
  },
);

// Bounds how long one page holds the writer: each changed message is indexed again.
const REFRESH_PAGE_MESSAGES = 100;
const REFRESH_PAGE_BYTES = 1_000_000;

/**
 * Brings one page of older messages, the newest first, to what messageSearchColumns stores today
 * and takes the messages of threads search never lists out of the indexes. Progress commits with
 * the page, so a stopped refresh continues where it was. False once nothing is left.
 */
export const refreshMessageSearchPage = Effect.fn("MessageSearchIndex.refreshPage")(function* (
  sql: SqlClient.SqlClient,
) {
  const page = yield* Effect.gen(function* () {
    const through = yield* pendingMessageSearchRefresh(sql);
    if (through === 0) return null;
    // octet_length reads a row's size without its text.
    const sizes = yield* sql<{ readonly rowid: number; readonly bytes: number }>`
      SELECT rowid, octet_length(payload_json) AS bytes
      FROM orchestration_v2_projection_messages
      WHERE rowid <= ${through} ORDER BY rowid DESC LIMIT ${REFRESH_PAGE_MESSAGES}
    `;
    let from = sizes.length < REFRESH_PAGE_MESSAGES ? 0 : sizes.at(-1)!.rowid;
    let bytes = 0;
    for (const [index, size] of sizes.entries()) {
      bytes += size.bytes;
      // A message past the limit on its own still makes a page.
      if (index > 0 && bytes > REFRESH_PAGE_BYTES) {
        from = sizes[index - 1]!.rowid;
        break;
      }
    }
    // Only these marks, which JSON keeps as they are, make a text read differently, and only Han
    // letters outside the Basic Multilingual Plane, whose UTF-8 starts with F0, add pairs. The rest
    // is skipped without parsing its JSON, unless it stores a search text to clear.
    const rows = yield* sql<{
      readonly rowid: number;
      readonly payload_json: string;
      readonly text: string;
      readonly search_text: string | null;
      readonly cjk_bigrams: string | null;
    }>`
      SELECT rowid, payload_json, json_extract(payload_json, '$.text') AS text, search_text,
             cjk_bigrams
      FROM orchestration_v2_projection_messages
      WHERE rowid BETWEEN ${from} AND ${through}
        AND streaming = 0
        AND (
          search_text IS NOT NULL
          OR instr(payload_json, '](') > 0
          OR instr(payload_json, ${"\\\\"}) > 0
          OR instr(payload_json, '&#9') > 0
          OR (
            instr(CAST(payload_json AS BLOB), x'f0') > 0
            AND payload_json GLOB ${"*[\u{20000}-\u{3fffd}]*"}
          )
        )
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
    `;
    return { through, from, rows };
  }).pipe(sql.withTransaction, NodeSqliteClient.readOnly);
  if (page === null) return false;

  const changed = page.rows.flatMap((row) => {
    const next = messageSearchColumns(row.text);
    return next.searchText === row.search_text && next.cjkBigrams === row.cjk_bigrams
      ? []
      : [{ ...row, ...next }];
  });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      // A repair that renumbered the messages since the read starts the refresh over.
      if ((yield* pendingMessageSearchRefresh(sql)) !== page.through) return;
      for (const row of changed) {
        // The update triggers index the message again. One rewritten since the read is current.
        // SQLite reads both texts: an unpaired surrogate would not survive a trip through here.
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET search_text = ${row.searchText}, cjk_bigrams = ${row.cjkBigrams}
          WHERE rowid = ${row.rowid}
            AND streaming = 0
            AND json_extract(payload_json, '$.text') = json_extract(${row.payload_json}, '$.text')
        `;
      }
      for (const index of [
        "orchestration_v2_message_search",
        "orchestration_v2_message_cjk_search",
      ]) {
        if (!(yield* hasTable(sql, index))) continue;
        yield* sql`
          DELETE FROM ${sql.literal(index)} WHERE rowid IN (
            SELECT messages.rowid
            FROM orchestration_v2_projection_messages AS messages
            CROSS JOIN orchestration_v2_projection_threads AS threads
              ON threads.thread_id = messages.thread_id
            WHERE messages.rowid BETWEEN ${page.from} AND ${page.through}
              AND ${sql.literal(excludedThreadSql("threads"))}
          )
        `;
      }
      yield* setPendingMessageSearchRefresh(sql, page.from - 1);
    }),
  );
  return page.from > 1;
});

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
  const indexed = yield* indexedNow(sql);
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
          WHERE ${indexed()}
            AND json_extract(messages.payload_json, '$.text') IS NOT NULL
        `;
      }
      if (hasCjkIndex) yield* fillMessageCjkSearch(sql);
      // The copy or VACUUM behind this rebuild may have renumbered the messages still to refresh.
      if (
        (yield* hasTable(sql, "orchestration_v2_projection_metadata")) &&
        (yield* pendingMessageSearchRefresh(sql)) > 0
      ) {
        yield* requestMessageSearchRefresh(sql);
      }
    }),
  );
});
