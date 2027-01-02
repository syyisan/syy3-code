import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { searchableMessageSegments, searchablePlanSegments } from "@t3tools/shared/threadFindText";
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { answeredReplyRunIds, isBlankSettledReply } from "@t3tools/shared/orchestrationV2Timeline";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveAttachmentPathById, threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { opensWindowsDrivePaths } from "../workspace/hostDrivePath.ts";
import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";

interface FindRow {
  readonly position: number;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}
interface FindPayload extends FindRow {
  readonly payload: string;
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly type: OrchestrationV2TurnItem["type"];
  readonly emptyText: boolean;
}
interface FindDocument extends FindRow {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}
interface FindVisual extends Omit<FindDocument, "count"> {
  readonly attachmentId: string;
}
interface RenderedDocument extends Omit<FindDocument, "count"> {
  readonly visual?: boolean;
  readonly segments: readonly string[];
  readonly sourceLength: number;
}
type CompletedScans = Map<
  string,
  {
    sequence: number;
    documents: readonly FindDocument[];
  }
>;
type CachedFindRow = FindRow | RenderedDocument;

interface RenderedSnapshot {
  current:
    | {
        key: string;
        sequence: number;
        rows?: readonly CachedFindRow[];
        readonly visualText: Map<string, string>;
        visualLength: number;
      }
    | undefined;
}
class TextKey extends Data.Class<{
  text: string;
  role: "user" | "assistant" | "plan";
  streaming: boolean;
  hasContext: boolean;
  cwd: string | undefined;
  skills: NonNullable<OrchestrationV2SearchThreadInput["skills"]>;
  theme: OrchestrationV2SearchThreadInput["theme"];
}> {}

function textKey(
  item: OrchestrationV2TurnItem,
  cwd: string | undefined,
  skills: TextKey["skills"],
  theme: TextKey["theme"],
) {
  return new TextKey({
    text:
      item.type === "proposed_plan"
        ? item.markdown
        : item.type === "user_message" || item.type === "assistant_message"
          ? item.text
          : "",
    role:
      item.type === "proposed_plan" ? "plan" : item.type === "user_message" ? "user" : "assistant",
    streaming: item.type === "assistant_message" && item.streaming,
    hasContext: item.type === "user_message" && item.context !== undefined,
    cwd,
    skills,
    theme,
  });
}

function parseText(key: TextKey, windowsDrivePaths: boolean): readonly string[] {
  return key.role === "plan"
    ? searchablePlanSegments(key.text, key.cwd, key.theme, windowsDrivePaths)
    : (searchableMessageSegments(
        {
          role: key.role,
          text: key.text,
          streaming: key.streaming,
          context: key.hasContext ? { version: 1, records: [] } : undefined,
        },
        key.cwd,
        key.skills,
        key.theme,
        windowsDrivePaths,
      ) ?? []);
}

function documentFor(row: OrchestrationV2ProjectedTurnItem, count: number): FindDocument {
  return {
    position: row.position,
    visibility: row.visibility,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    entryId:
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? row.item.messageId
        : row.item.id,
    runId: row.item.runId,
    count,
  };
}

function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

const LARGE_TEXT_CAPACITY = 32;
const RENDERED_SNAPSHOT_MAX_ROWS = 8192;
// Segments may retain slices of their source text, so the budget includes both.
const RENDERED_SNAPSHOT_MAX_CHARS = 2_097_152;

function cacheRenderedRows(
  rows: readonly (FindPayload | FindVisual | RenderedDocument)[],
  rendered: readonly RenderedDocument[],
): readonly CachedFindRow[] | undefined {
  if (rows.length > RENDERED_SNAPSHOT_MAX_ROWS) return undefined;
  let charsLeft = RENDERED_SNAPSHOT_MAX_CHARS;
  const kept: CachedFindRow[] = [];
  for (const [index, doc] of rendered.entries()) {
    // A visual whose text is missing has nothing to find.
    if (doc.visual && doc.sourceLength === 0) continue;
    const size =
      doc.sourceLength +
      // A visual's one segment is its source, so it is held once.
      (doc.visual ? 0 : doc.segments.reduce((sum, text) => sum + text.length, 0));
    if (size <= charsLeft) {
      charsLeft -= size;
      kept.push(doc);
      continue;
    }
    const row = rows[index]!;
    // Cards, visuals and empty reply fallbacks depend on other rows in the snapshot.
    // A normal message or plan can be loaded on its own for the next query.
    if (!("payload" in row) || row.emptyText || row.type === "user_input_request") return undefined;
    const { position, visibility, sourceThreadId, sourceItemId } = row;
    kept.push({ position, visibility, sourceThreadId, sourceItemId });
  }
  return kept;
}

/** Source characters counted in already rendered messages before other work gets a turn. */
const RENDERED_SCAN_BATCH_LENGTH = 65_536;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** How many letters and digits `a` and `b` share walking from `aAt` and `bAt`, skipping the rest. */
function sharedRun(a: string, aAt: number, b: string, bAt: number, step: 1 | -1): number {
  let shared = 0;
  for (;;) {
    while (a[aAt] !== undefined && !WORD_CHARACTER.test(a[aAt]!)) aAt += step;
    if (a[aAt] === undefined) return shared;
    while (b[bAt] !== undefined && !WORD_CHARACTER.test(b[bAt]!)) bAt += step;
    if (a[aAt] !== b[bAt]) return shared;
    shared++;
    aAt += step;
    bAt += step;
  }
}

/**
 * Where find starts in the start's entry. A search snippet is cut from the
 * message's source, which the rendered text differs from (markdown marks,
 * collapsed whitespace, paths shown as labels), so its hit is the rendered one
 * sharing the most letters and digits on both sides.
 */
function startOccurrence(
  segments: readonly string[],
  query: string,
  start: NonNullable<OrchestrationV2SearchThreadInput["start"]>,
): number {
  const { near } = start;
  if (!near) return start.occurrence;
  // Hits are numbered per segment, but a snippet reads on past a paragraph or heading.
  const whole = segments.join("\n");
  const symbolsOnly = !WORD_CHARACTER.test(query);
  let previousEnd = 0;
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let base = 0;
  for (const text of segments) {
    const lengths: number[] = [];
    const offsets = findThreadSearchOccurrences(text, query, lengths);
    for (const [index, offset] of offsets.entries()) {
      const at = base + offset;
      const end = at + lengths[index]!;
      const current = occurrence++;
      // Consecutive symbol hits with no letters or digits between them see the
      // same context on both sides. Score only the first, which wins the tie.
      if (symbolsOnly) {
        const sameContext = current > 0 && !WORD_CHARACTER.test(whole.slice(previousEnd, at));
        previousEnd = end;
        if (sameContext) continue;
      }
      const shared =
        sharedRun(near.before, near.before.length - 1, whole, at - 1, -1) +
        sharedRun(near.after, 0, whole, end, 1);
      if (shared > best.shared) best = { occurrence: current, shared };
    }
    base += text.length + 1;
  }
  return best.occurrence;
}

function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, "index" | "start" | "offset">,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let startIndex = 0;
  const entries: Array<NonNullable<OrchestrationV2SearchThreadResult["navigation"]>[number]> = [];
  for (const { entryId, runId, count } of documents) {
    if (count === 0) continue;
    entries.push({ entryId, runId, count, startIndex });
    startIndex += count;
  }
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from(
          { length: 17 },
          (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!,
        );
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : {
            entryId: selected.document.entryId,
            runId: selected.document.runId,
            occurrence: selected.occurrence,
          },
  };
}

export const makeThreadFind = Effect.fn("makeThreadFind")(function* (
  readIndex: (threadId: ThreadId) => Effect.Effect<
    readonly (Omit<FindRow, "position"> & {
      readonly item: Pick<OrchestrationV2TurnItem, "type" | "runId">;
    })[],
    ProjectionStoreV2Error
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  // Chat shows inline `C:\x` as code where this host cannot open drive paths; find matches that.
  // Without a spawner the capability is unknown, and chat links drive paths when it is unknown.
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const windowsDrivePaths = yield* Effect.cached(
    Option.match(spawner, {
      onNone: () => Effect.succeed(true),
      onSome: (service) =>
        opensWindowsDrivePaths().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, service),
        ),
    }),
  );
  const encodeCacheKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        query: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        theme: OrchestrationV2SearchThreadInput.fields.theme,
        noneSelectedLabel: OrchestrationV2SearchThreadInput.fields.noneSelectedLabel,
      }),
    ),
  );
  const encodeSources = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
  );
  const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
  const isSnapshotError = Schema.is(
    Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
  );
  const load = Effect.fn("ThreadFind.load")(function* (
    threadId: ThreadId,
    rows: readonly FindRow[],
  ) {
    if (rows.length === 0) return [];
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    ).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const payloads = yield* sql<{
      thread_id: string;
      turn_item_id: string;
      payload_json: string;
      entry_id: string;
      run_id: OrchestrationV2TurnItem["runId"];
      item_type: OrchestrationV2TurnItem["type"];
      empty_text: number | null;
    }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.runId') AS run_id,
        json_extract(item.payload_json, '$.type') AS item_type,
        trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) = '' AS empty_text
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const byThread = new Map<string, Map<string, (typeof payloads)[number]>>();
    for (const row of payloads) {
      let items = byThread.get(row.thread_id);
      if (!items) byThread.set(row.thread_id, (items = new Map()));
      items.set(row.turn_item_id, row);
    }
    return yield* Effect.forEach(rows, (row) => {
      const payload = byThread.get(row.sourceThreadId)?.get(row.sourceItemId);
      return payload === undefined
        ? Effect.fail(new ProjectionStoreReadError({ threadId }))
        : Effect.succeed({
            ...row,
            payload: payload.payload_json,
            entryId: payload.entry_id,
            runId: payload.run_id,
            type: payload.item_type,
            emptyText: payload.empty_text === 1,
          });
    });
  });
  const loadAll = Effect.fnUntraced(function* (threadId: ThreadId, rows: readonly FindRow[]) {
    const loaded: FindPayload[] = [];
    for (let start = 0; start < rows.length; start += 128) {
      loaded.push(...(yield* load(threadId, rows.slice(start, start + 128))));
    }
    return loaded;
  });
  const parse = (key: TextKey) =>
    Effect.map(windowsDrivePaths, (drivePaths) => parseText(key, drivePaths));
  const makeTextCache = (capacity: number) => Cache.make({ capacity, lookup: parse });
  // Text keys are message content, so entries never go stale. Cache TTL only expires on access
  // and would keep the last searched threads forever. Each search borrows this for its whole
  // stream, and all of it is dropped once Find is idle.
  const findCaches = yield* RcRef.make({
    acquire: Effect.all({
      // Scans visit every message; a cache smaller than the thread churns without hits.
      text: makeTextCache(8192),
      // Bounded separately because each entry can hold a large body; typing reuses the parse.
      largeText: makeTextCache(LARGE_TEXT_CAPACITY),
      scans: Effect.sync((): CompletedScans => new Map()),
      rendered: Effect.sync((): RenderedSnapshot => ({ current: undefined })),
    }),
    idleTimeToLive: "1 minute",
  });
  const snapshot = Effect.fn("ThreadFind.snapshot")(
    function* (
      input: OrchestrationV2SearchThreadInput,
      scans: CompletedScans,
      renderedSnapshot: RenderedSnapshot,
    ) {
      const { threadId, theme, noneSelectedLabel } = input;
      // The newest event of the thread and its fork sources identifies the snapshot. Reading it with
      // the thread answers a cached search in one round trip.
      const active = yield* sql<{ cwd: string | null; sequence: number }>`
      SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd, (
        WITH RECURSIVE source_threads(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT json_extract(source.payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads source
          JOIN source_threads s ON s.thread_id = source.thread_id
          WHERE json_extract(source.payload_json, '$.forkedFrom.type') = 'run'
        )
        SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events
        -- The planner otherwise walks every V2 event backwards from the newest,
        -- which takes seconds for a thread that has been idle a long time.
        INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id IN (SELECT thread_id FROM source_threads)
      ) AS sequence
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
      if (!active[0]) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      const { sequence } = active[0];
      const cwd = active[0].cwd ?? undefined;
      const cacheKey = yield* encodeCacheKey({
        threadId,
        cwd,
        query: input.query,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
      });
      // Completed scans keep counts only; a snippet's hit is found in the rendered text.
      const cached = input.start?.near ? undefined : scans.get(cacheKey);
      if (cached?.sequence === sequence) {
        const selected = selectMatch(cached.documents, input);
        scans.delete(cacheKey);
        scans.set(cacheKey, cached);
        return { result: resultForSelection(selected, cached.documents, cached.sequence) };
      }
      const documentKey = yield* encodeCacheKey({
        threadId,
        cwd,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
      });
      const rendered = renderedSnapshot.current;
      if (rendered?.key === documentKey && rendered.sequence === sequence && rendered.rows) {
        const missing = rendered.rows.filter((row) => !("segments" in row));
        const loaded = yield* loadAll(threadId, missing);
        let index = 0;
        return {
          cachedRows: rendered.rows.map((row) => ("segments" in row ? row : loaded[index++]!)),
          cwd,
          sequence,
          cacheKey,
          documentKey,
        };
      }
      const index = yield* readIndex(threadId);
      const visualRows = index.flatMap((row, position) =>
        row.item.type === "dynamic_tool" ? [{ ...row, position }] : [],
      );
      // The fork index sets the visible rows. Fetch only their output, since the full payload
      // can include the entire HTML source.
      const renders =
        visualRows.length === 0
          ? []
          : yield* sql<{
              row_index: number;
              run_id: FindDocument["runId"];
              toolName: string;
              output: string | null;
            }>`
        SELECT CAST(wanted.key AS INTEGER) AS row_index, item.run_id,
          json_extract(item.payload_json, '$.toolName') AS toolName,
          item.payload_json -> '$.output' AS output
        FROM json_each(${yield* encodeSources(
          visualRows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
        )}) AS wanted
        CROSS JOIN orchestration_v2_projection_turn_items AS item
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
        WHERE item.type = 'dynamic_tool' AND item.status = 'completed'
          AND item.inline_work_output = 1
          AND (instr(toolName, 'html_render') > 0 OR toolName = 'execute')
      `;
      const visuals = renders.map(({ row_index, ...render }) => ({
        ...visualRows[row_index]!,
        ...render,
      }));
      const candidates = index
        .map((row, position) => ({ ...row, position }))
        .filter((row) =>
          ["user_message", "assistant_message", "proposed_plan", "user_input_request"].includes(
            row.item.type,
          ),
        );
      const payloads = yield* loadAll(threadId, candidates);
      // Only runs with an empty reply can hide its fallback, so other tool payloads stay unread.
      const emptyReplyRunIds = new Set(
        payloads.flatMap((row) =>
          row.type === "assistant_message" && row.emptyText && row.runId !== null
            ? [row.runId]
            : [],
        ),
      );
      const toolPayloads = yield* loadAll(
        threadId,
        index
          .map((row, position) => ({ ...row, position }))
          .filter(
            (row) =>
              row.item.type === "dynamic_tool" &&
              row.item.runId !== null &&
              emptyReplyRunIds.has(row.item.runId),
          ),
      );
      const compactedRunIds = new Set(
        index.flatMap((row) =>
          row.item.type === "compaction" && row.item.runId !== null ? [row.item.runId] : [],
        ),
      );
      return {
        payloads,
        toolPayloads,
        visuals,
        compactedRunIds,
        cwd,
        sequence,
        cacheKey,
        documentKey,
      };
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isSnapshotError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
        ),
      ),
  );
  const searchThreadStream = (input: OrchestrationV2SearchThreadInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { scans, rendered: renderedSnapshot, ...textCache } = yield* RcRef.get(findCaches);
        // Release SQLite before decoding and parsing. Both frames describe one snapshot.
        const data = yield* snapshot(input, scans, renderedSnapshot);
        if (data.result) return Stream.succeed(data.result);
        const { cwd, sequence, cacheKey, documentKey } = data;
        const payloads = data.payloads ?? [];
        const toolPayloads = data.toolPayloads ?? [];
        const decode = (row: FindPayload) =>
          decodeItem(row.payload).pipe(
            Effect.map((item) => ({ ...row, item })),
            Effect.mapError(
              (cause) => new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
        // An answered question card shows its questions and answers, including an answer sent
        // during the same run, which must not match again as its own message.
        const foldedAnswerRunIds = new Map<string, OrchestrationV2TurnItem["runId"]>();
        const answeredCards = new Map<number, RenderedDocument>();
        for (const payload of payloads) {
          if (payload.type !== "user_input_request") continue;
          const decoded = yield* decode(payload);
          const { item } = decoded;
          if (item.type !== "user_input_request" || !item.questionAnswer) continue;
          foldedAnswerRunIds.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
          // The timeline replaces an answered Claude resume prompt with its run's compaction.
          if (
            item.runId !== null &&
            data.compactedRunIds?.has(item.runId) &&
            claudeResumeCompactionAge(item.questionAnswer) !== null
          )
            continue;
          // The web card shows only the stored question text, and its translated label for an
          // empty optional choice, which older clients do not send.
          const questionTextById = item.questionAnswer.questionTextById;
          const segments = questionAnswerEntries(item.questionAnswer, item.questions).flatMap(
            (entry) =>
              [
                questionTextById?.[entry.id],
                entry.noneSelected ? (input.noneSelectedLabel ?? "None selected") : entry.text,
              ].filter((text): text is string => Boolean(text)),
          );
          answeredCards.set(payload.position, {
            ...documentFor(decoded, 0),
            segments,
            sourceLength: segments.reduce((sum, text) => sum + text.length, 0),
          });
        }
        // The timeline hides an empty reply's fallback when its run shows an HTML render or MCP app.
        const embeddedResultRunIds = new Set<OrchestrationV2TurnItem["runId"]>();
        for (const payload of toolPayloads) {
          const { item } = yield* decode(payload);
          if (
            item.type === "dynamic_tool" &&
            ((item.status === "completed" && htmlRenderFromToolItem(item)) ||
              mcpAppFromToolItem(item))
          )
            embeddedResultRunIds.add(item.runId);
        }
        const blankReplies = new Set<FindPayload>();
        for (const payload of payloads) {
          if (payload.type !== "assistant_message" || !payload.emptyText) continue;
          const { item } = yield* decode(payload);
          if (item.type === "assistant_message" && isBlankSettledReply(item))
            blankReplies.add(payload);
        }
        const answeredRunIds = answeredReplyRunIds(
          payloads.flatMap((row) =>
            row.type === "assistant_message"
              ? [{ runId: row.runId, blank: blankReplies.has(row) }]
              : [],
          ),
        );
        const uncached: Array<FindPayload | FindVisual> = payloads.filter(
          (row) =>
            !(blankReplies.has(row) && row.runId !== null && answeredRunIds.has(row.runId)) &&
            (row.type !== "user_input_request" || answeredCards.has(row.position)) &&
            !(row.type === "user_message" && foldedAnswerRunIds.get(row.entryId) === row.runId),
        );
        if (fileSystem && config && data.visuals?.length) {
          for (const visual of data.visuals) {
            const item = {
              toolName: visual.toolName,
              output: Option.getOrUndefined(decodeOutput(visual.output)),
            };
            if (!htmlRenderFromToolItem(item)) continue;
            const [attachmentId] = threadHtmlRenderAttachmentIds(visual.sourceThreadId, [item]);
            if (attachmentId === undefined) continue;
            uncached.push({
              position: visual.position,
              visibility: visual.visibility,
              sourceThreadId: visual.sourceThreadId,
              sourceItemId: visual.sourceItemId,
              entryId: visual.sourceItemId,
              runId: visual.run_id,
              attachmentId,
            });
          }
          uncached.sort((a, b) => a.position - b.position);
        }
        const rows = data.cachedRows ?? uncached;
        const current = renderedSnapshot.current;
        const retained: NonNullable<RenderedSnapshot["current"]> =
          current?.key === documentKey && current.sequence === sequence
            ? current
            : {
                key: documentKey,
                sequence,
                visualText: new Map<string, string>(),
                visualLength: 0,
              };
        renderedSnapshot.current = retained;
        const documents = new Map<number, FindDocument & RenderedDocument>();
        const visualText = Effect.fnUntraced(function* (attachmentId: string) {
          const cached = retained.visualText.get(attachmentId);
          if (cached !== undefined) return cached;
          if (!fileSystem || !config) return "";
          const path = resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId,
          });
          if (!path?.endsWith(".html")) return "";
          const text = yield* fileSystem
            .readFileString(`${path}.txt`)
            .pipe(Effect.orElseSucceed(() => ""));
          // Keep text already seen if typing cancels the scan before a full snapshot is ready.
          if (
            text &&
            retained.rows === undefined &&
            retained.visualText.size < RENDERED_SNAPSHOT_MAX_ROWS &&
            retained.visualLength + text.length <= RENDERED_SNAPSHOT_MAX_CHARS
          ) {
            retained.visualText.set(attachmentId, text);
            retained.visualLength += text.length;
          }
          return text;
        });
        // Large bodies this scan resolved; the first LARGE_TEXT_CAPACITY are the ones it holds in
        // the LRU. Caching more would evict one the next keystroke's scan needs first, so every
        // lookup would miss; the rest are parsed once per scan instead.
        const largeSeen = MutableHashMap.empty<TextKey, readonly string[]>();
        const largeSegments = Effect.fnUntraced(function* (key: TextKey) {
          const seen = MutableHashMap.get(largeSeen, key);
          if (Option.isSome(seen)) return seen.value;
          const held = yield* Cache.getOption(textCache.largeText, key);
          const segments = Option.isSome(held)
            ? held.value
            : MutableHashMap.size(largeSeen) >= LARGE_TEXT_CAPACITY
              ? yield* parse(key)
              : yield* Cache.get(textCache.largeText, key);
          MutableHashMap.set(largeSeen, key, segments);
          return segments;
        });
        let scannedLength = 0;
        const count = Effect.fnUntraced(function* (
          row: FindPayload | FindVisual | RenderedDocument,
        ) {
          const cached = documents.get(row.position);
          if (cached) return cached;
          let rendered: RenderedDocument;
          const card = "segments" in row ? undefined : answeredCards.get(row.position);
          if ("segments" in row) {
            rendered = row;
          } else if ("attachmentId" in row) {
            const { attachmentId, ...document } = row;
            const text = yield* visualText(attachmentId);
            rendered = { ...document, visual: true, segments: [text], sourceLength: text.length };
          } else if (card) {
            rendered = card;
          } else {
            const decoded = yield* decode(row);
            const key = textKey(decoded.item, cwd, input.skills ?? [], input.theme);
            const segments =
              decoded.item.type === "assistant_message" &&
              row.emptyText &&
              embeddedResultRunIds.has(decoded.item.runId)
                ? []
                : key.text.length <= 32_768
                  ? yield* Cache.get(textCache.text, key)
                  : yield* largeSegments(key);
            rendered = { ...documentFor(decoded, 0), segments, sourceLength: key.text.length };
          }
          const hits = countSegments(rendered.segments, input.query);
          const document = {
            ...rendered,
            count: rendered.visual ? Math.min(1, hits) : hits,
          };
          documents.set(row.position, document);
          // Parsing a message can be slow; counting in rendered text is not, so it yields per batch.
          scannedLength += rendered.sourceLength;
          if (!("segments" in row) || scannedLength >= RENDERED_SCAN_BATCH_LENGTH) {
            scannedLength = 0;
            yield* Effect.yieldNow;
          }
          return document;
        });
        const finish = Effect.gen(function* () {
          for (const row of rows) yield* count(row);
          const rendered = rows.map((row) => documents.get(row.position)!);
          const ordered = rendered.filter((doc) => !doc.visual || doc.sourceLength > 0);
          if (data.cachedRows === undefined) {
            const kept = cacheRenderedRows(rows, rendered);
            if (kept !== undefined) {
              retained.rows = kept;
              retained.visualText.clear();
              retained.visualLength = 0;
            }
          }
          scans.delete(cacheKey);
          scans.set(cacheKey, {
            sequence,
            documents: ordered.map(
              ({ segments: _segments, sourceLength: _sourceLength, ...document }) => document,
            ),
          });
          if (scans.size > 8) {
            const oldest = scans.keys().next().value;
            if (oldest !== undefined) scans.delete(oldest);
          }
          const { start } = input;
          const startDocument = start?.near && ordered.find((doc) => doc.entryId === start.entryId);
          const from = startDocument
            ? {
                ...input,
                start: {
                  entryId: start.entryId,
                  occurrence: startOccurrence(startDocument.segments, input.query, start),
                },
              }
            : input;
          return resultForSelection(selectMatch(ordered, from), ordered, sequence);
        });
        if (input.index !== undefined || (input.offset ?? 0) !== 0)
          return Stream.fromEffect(finish);
        const startIndex = rows.findIndex((row) => row.entryId === input.start?.entryId);
        const startRow = rows[startIndex];
        const anchor =
          startRow && (!("attachmentId" in startRow) || (yield* count(startRow)).sourceLength > 0)
            ? startIndex
            : 0;
        for (let step = 0; step <= rows.length; step++) {
          const index = (anchor + step) % rows.length;
          const row = rows[index];
          if (!row) break;
          const document = yield* count(row);
          const occurrence =
            step === 0 && row.entryId === input.start?.entryId
              ? Math.min(
                  startOccurrence(document.segments, input.query, input.start),
                  document.count,
                )
              : 0;
          if (occurrence >= document.count) continue;
          const first: OrchestrationV2SearchThreadResult = {
            complete: false,
            snapshotSequence: sequence,
            totalMatches: 1,
            activeIndex: 0,
            match: { entryId: document.entryId, runId: document.runId, occurrence },
          };
          return Stream.concat(Stream.succeed(first), Stream.fromEffect(finish));
        }
        return Stream.fromEffect(finish);
      }),
    );
  return {
    searchThreadStream,
    searchThread: (input: OrchestrationV2SearchThreadInput) =>
      searchThreadStream(input).pipe(
        Stream.runCollect,
        Effect.map((results) => results[results.length - 1]!),
      ),
  };
});
