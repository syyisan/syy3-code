import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import { isMissingIndexEntry } from "../persistence/Sqlite.ts";
import type { RecordedCheckpointScope } from "./CheckpointService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  joinDamagedForkTransfers,
  mayBeRunFork,
  runForkAncestry,
  runForkSource,
} from "./forkRetention.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content. `repairIndexes` rebuilds
   * a damaged event index, which can hold the writer for minutes, so only offline callers pass it.
   */
  readonly pruneEventStore: (
    betweenPages?: Effect.Effect<void>,
    options?: { readonly repairIndexes?: boolean },
  ) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
  /**
   * Finishes a deleted thread's purge, then runs `write` while no purge can touch the thread.
   * None, without running it, when the thread is live, something still reads its content, or
   * `clearSnapshots` could not delete every snapshot its checkpoint scopes name.
   */
  readonly replaceDeletedThread: <A, E, R, R2>(
    threadId: ThreadId,
    input: {
      readonly clearSnapshots: (
        recorded: ReadonlyArray<RecordedCheckpointScope>,
      ) => Effect.Effect<boolean, never, R2>;
      readonly write: Effect.Effect<A, E, R>;
    },
  ) => Effect.Effect<Option.Option<A>, E | ProjectionMaintenanceError, R | R2>;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
const HEAD_SCAN_STREAMS = 500;
// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Only the v2 migration made legacy receipts, so every later receipt has a higher rowid. This
// holds the newest legacy thread receipt a pass left, and later passes read no further.
const LEGACY_RECEIPTS_THROUGH = "legacy-receipts-through";
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Every thread_id table that holds conversation text. The thread row stays as the tombstone, and
// the metadata that storage cleanup and usage history still read (checkpoints, provider sessions,
// provider turns, run attempts, context transfers) stays with it. Storage cleanup removes the
// checkpoint rows itself, once the refs they name are gone.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "mcp_app_model_context",
  // Reports in a database adopted from T3 Code; their traces quote the conversation.
  "agent_feedback",
  // A legacy thread's transcript source; deleting it means the importer has nothing to restore.
  "projection_thread_messages",
] as const;

const projectionContentTable = (table: (typeof DELETED_THREAD_CONTENT_TABLES)[number]) =>
  table.startsWith("orchestration_v2_projection_");

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A purge commits batch by batch, so a thread restored between two would lose what is new.
    const purgeLock = yield* Semaphore.make(1);

    const promptSequence = sql`CASE WHEN json_valid(payload_json) THEN
      CASE WHEN json_type(payload_json, '$.promptSequence') = 'integer'
        THEN json_extract(payload_json, '$.promptSequence') END
    END`;
    const usesPromptReference = sql`event_type IN ('subagent.updated', 'turn-item.updated')`;
    const isRunning = sql`(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END
    ) IS 'running'`;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      unreadableReferences: Set<string>,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{
          readonly stream_id: string;
          readonly prompt_sequence: number | null;
        }>`
          SELECT stream_id, ${promptSequence} AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND ${usesPromptReference}
            AND (${promptSequence} IS NOT NULL OR NOT json_valid(payload_json))
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) {
          if (row.prompt_sequence === null) unreadableReferences.add(row.stream_id);
          else referenced.add(row.prompt_sequence);
        }
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    // One row missing from an index fails the whole page, so delete such a page row by row and keep
    // that row. Pass sequences newest first: a kept row adds the older anchor it borrows from to
    // `referenced`.
    const deleteEvents = Effect.fnUntraced(function* (
      sequences: ReadonlyArray<number>,
      referenced: Set<number>,
      repairIndexes: boolean,
    ) {
      const obsolete = sequences.filter((sequence) => !referenced.has(sequence));
      if (obsolete.length === 0) return 0;
      // The failed statement may already have changed other indexes, so each attempt rolls back.
      const remove = (batch: ReadonlyArray<number>) =>
        sql
          .withTransaction(sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(batch)}`)
          .pipe(Effect.as(batch.length));
      const removeEach = Effect.gen(function* () {
        let deleted = 0;
        for (const sequence of obsolete) {
          if (referenced.has(sequence)) continue;
          deleted += yield* remove([sequence]).pipe(
            Effect.catchIf(isMissingIndexEntry, () =>
              sql<{ readonly prompt_sequence: number | null }>`
                SELECT ${promptSequence} AS prompt_sequence
                FROM orchestration_events WHERE sequence = ${sequence}
              `.pipe(
                Effect.map(([row]) => {
                  if (row && row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                  return 0;
                }),
              ),
            ),
          );
        }
        yield* Effect.logWarning(
          "Kept history events that a damaged database index cannot delete.",
          { keptEventCount: obsolete.length - deleted },
        );
        return deleted;
      });
      return yield* remove(obsolete).pipe(
        Effect.catchIf(isMissingIndexEntry, () =>
          repairIndexes
            ? sql`REINDEX orchestration_events`.pipe(Effect.andThen(remove(obsolete)))
            : removeEach,
        ),
      );
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
      repairIndexes: boolean,
    ) {
      const unreadableReferences = new Set<string>();
      const referenced = yield* readPromptReferences(
        throughSequence,
        head,
        unreadableReferences,
        betweenPages,
      );
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      // Walks streams in descending key order, one index seek per stream landing on its head, so
      // each page stays bounded however long or many the streams are. A later page's seed row is
      // only the cursor: its NULL sequence joins no event.
      let below: { readonly kind: string; readonly stream: string } | undefined;
      while (true) {
        const start = below
          ? sql`SELECT ${below.kind}, ${below.stream}, NULL, 0`
          : sql`
              SELECT aggregate_kind, stream_id, sequence, 1 FROM (
                SELECT aggregate_kind, stream_id, sequence FROM orchestration_events
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            `;
        const heads = yield* sql<{
          readonly aggregate_kind: string;
          readonly stream_id: string;
          readonly prompt_sequence: number | null;
        }>`
          WITH RECURSIVE heads(aggregate_kind, stream_id, sequence, n) AS (
            ${start}
            UNION ALL
            SELECT event.aggregate_kind, event.stream_id, event.sequence, heads.n + 1
            FROM heads
            JOIN orchestration_events AS event ON event.sequence = coalesce(
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind = heads.aggregate_kind AND stream_id < heads.stream_id
                ORDER BY stream_id DESC, stream_version DESC
                LIMIT 1
              ),
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind < heads.aggregate_kind
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            )
            WHERE heads.n < ${HEAD_SCAN_STREAMS}
          )
          SELECT
            event.aggregate_kind,
            event.stream_id,
            CASE
              WHEN event.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
              THEN ${promptSequence}
            END AS prompt_sequence
          FROM heads
          JOIN orchestration_events AS event ON event.sequence = heads.sequence
          ORDER BY heads.n
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of heads) {
          if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
        }
        yield* betweenPages;
        const last = heads.at(-1);
        if (last === undefined || heads.length < HEAD_SCAN_STREAMS) break;
        below = { kind: last.aggregate_kind, stream: last.stream_id };
      }
      let referencesThrough = head;
      let deleted = 0;
      let cursor = throughSequence + 1;
      while (cursor > 1) {
        const rows = yield* sql<{
          readonly sequence: number;
          readonly stream_id: string;
          readonly prunable: number;
          readonly unreadable_reference: number;
          readonly prompt_anchor: number;
        }>`
          SELECT
            event.sequence,
            event.stream_id,
            ${usesPromptReference} AND NOT json_valid(event.payload_json) AS unreadable_reference,
            CASE WHEN ${usesPromptReference} AND json_valid(event.payload_json)
              THEN json_type(event.payload_json, '$.prompt') = 'text' AND ${promptSequence} IS NULL
              ELSE 0 END AS prompt_anchor,
            CASE
              WHEN event.application_event_version = 1 OR NOT json_valid(event.payload_json) THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND ${isRunning} THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.stream_version = (
                SELECT MAX(newer.stream_version) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence < ${cursor}
          -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
          ORDER BY event.sequence DESC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => {
          if (row.unreadable_reference === 1) unreadableReferences.add(row.stream_id);
          return row.prunable === 1;
        });
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly stream_id: string;
                readonly unreadable_reference: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  stream_id,
                  ${usesPromptReference} AND NOT json_valid(payload_json) AS unreadable_reference,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    THEN ${promptSequence}
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                if (row.unreadable_reference === 1) unreadableReferences.add(row.stream_id);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              // Prompt anchors belong to the same stream as their borrowers.
              const obsolete = candidates
                .filter(
                  (row) => row.prompt_anchor !== 1 || !unreadableReferences.has(row.stream_id),
                )
                .map((row) => row.sequence);
              return yield* deleteEvents(obsolete, referenced, repairIndexes);
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? 1;
      }
      return deleted;
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
      repairIndexes: boolean,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      let legacyReceiptsThrough = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AND json_valid(event.payload_json) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          deletedEventCount += yield* deleteEvents(obsolete, new Set(), repairIndexes);
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.command_type = 'legacy'
            AND receipt.aggregate_kind = 'thread'
            AND receipt.rowid > ${cursor}
            AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        for (const row of rows) {
          if (row.imported === 0) legacyReceiptsThrough = row.row_id;
        }
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount, legacyReceiptsThrough };
    });

    // A run fork shows its source's history without copying it, through any chain of forks, and a
    // pending merge-back still reads its source. Such a deleted thread keeps its content until
    // every live thread that shows it is deleted too.
    const purgeableThreads = (deletedThreadId: ThreadId | undefined) =>
      sql<{
        readonly thread_id: string;
      }>`
      WITH RECURSIVE ${runForkAncestry(
        sql,
        sql`
        UNION
        SELECT transfer.source_thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        JOIN orchestration_v2_projection_threads AS target
          ON target.thread_id = transfer.target_thread_id
        WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
          AND target.deleted_at IS NULL
      `,
      )},
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT ${runForkSource(sql)}
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              ${joinDamagedForkTransfers(sql)}
              WHERE ${mayBeRunFork(sql)}
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
        AND json_valid(thread.payload_json)
        AND thread.thread_id NOT IN (SELECT thread_id FROM shown_fork_ancestry)
        -- Earlier effects still read the thread; a later purge or sweep takes it.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            -- Title generation has its own lane and needs nothing the purge removes. A held
            -- queue's retry waits minutes and does nothing to a deleted thread.
            AND effect.effect_type NOT IN (
              'thread-content.purge', 'thread-title.generate', 'queue-hold.retry'
            )
        )
        -- A live parent settles its delegated task from this child's runs.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
        )
        -- The delete's own purge always runs; the sweep only takes threads with something left.
        AND ${
          deletedThreadId !== undefined
            ? sql`1 = 1`
            : sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
            SELECT 1 FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = thread.thread_id
              AND event_type IN ('thread.created', 'thread.deleted')
              AND CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE} END
          )`,
                sql`(CASE WHEN json_valid(thread.payload_json) THEN json_type(thread.payload_json, '$.guestShare') END) IS NOT NULL`,
                // An interrupted pass leaves events the purge does not keep.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type NOT IN ('thread.created', 'thread.deleted')
                    AND json_valid(payload_json)
                    AND NOT (
                      event_type = 'run.updated'
                      AND ${isRunning}
                    )
                )`,
                // The purge deletes settled requests and clears a failed one's error.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND json_valid(effect.payload_json)
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
                    )
                )`,
                ...DELETED_THREAD_CONTENT_TABLES.map(
                  (table) =>
                    sql`EXISTS (
                      SELECT 1 FROM ${sql(table)}
                      WHERE thread_id = thread.thread_id
                        ${projectionContentTable(table) ? sql`AND json_valid(payload_json)` : sql``}
                    )`,
                ),
              ])
        }
    `.pipe(NodeSqliteClient.readOnly);

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
      repairIndexes = false,
    ) {
      const threads = yield* purgeableThreads(deletedThreadId);
      let purged = 0;
      for (const { thread_id: threadId } of threads) {
        purged += yield* purgeLock.withPermit(
          Effect.gen(function* () {
            // While earlier threads were purged, this one may have come back and gained a fork.
            const current = yield* purgeableThreads(ThreadId.make(threadId));
            return current.some((thread) => thread.thread_id === threadId)
              ? yield* purgeThread(threadId, betweenPages, repairIndexes)
              : 0;
          }),
        );
      }
      return purged;
    });

    const purgeThread = Effect.fnUntraced(function* (
      threadId: string,
      betweenPages: Effect.Effect<void>,
      repairIndexes = false,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      let purged = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
      ) {
        for (;;) {
          const rows = yield* deleteBatch;
          purged += rows.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (rows.length < PURGE_BATCH_SIZE) return;
        }
      });
      const tombstone = sql`(
        SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      )`;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_remove(
          json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
          '$.guestShare'
        )
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${threadId}
          AND event_type IN ('thread.created', 'thread.deleted')
          AND json_valid(payload_json)
      `;
      // The head row only holds the stream's position, so any other head becomes the tombstone.
      // First, so the head never borrows a prompt from an anchor already deleted below.
      yield* sql`
        UPDATE orchestration_events
        SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
        WHERE sequence = (
            SELECT MAX(sequence) FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          )
          AND event_type NOT IN ('thread.created', 'thread.deleted')
          AND json_valid(payload_json)
          AND NOT (
            event_type = 'run.updated' AND ${isRunning}
          )
      `;
      for (const table of DELETED_THREAD_CONTENT_TABLES) {
        yield* drain(sql`
          DELETE FROM ${sql(table)}
          WHERE rowid IN (
            SELECT rowid FROM ${sql(table)}
            WHERE thread_id = ${threadId}
              ${projectionContentTable(table) ? sql`AND json_valid(payload_json)` : sql``}
            LIMIT ${PURGE_BATCH_SIZE}
          )
          RETURNING 1 AS purged
        `);
      }
      // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
      const referenced = new Set<number>();
      for (let cursor = Number.MAX_SAFE_INTEGER; ;) {
        const page = yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly sequence: number }>`
              SELECT sequence FROM orchestration_events
                INDEXED BY idx_orchestration_events_agent_stream_sequence
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type NOT IN ('thread.created', 'thread.deleted')
                AND json_valid(payload_json)
                AND NOT (
                  event_type = 'run.updated' AND ${isRunning}
                )
                AND sequence < ${cursor}
                AND sequence < (
                  SELECT MAX(sequence) FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                )
              -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
              ORDER BY sequence DESC
              LIMIT ${PURGE_BATCH_SIZE}
            `;
            const sequences = rows.map((row) => row.sequence);
            return {
              sequences,
              deleted: yield* deleteEvents(sequences, referenced, repairIndexes),
            };
          }),
        );
        purged += page.deleted;
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (page.sequences.length < PURGE_BATCH_SIZE) break;
        cursor = page.sequences.at(-1) ?? 0;
      }
      // Settled requests can hold answers, feedback, and titles. A failed one stays as the
      // marker that keeps a deleted thread's worktree, so only its text goes.
      yield* sql`
        DELETE FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
          AND json_valid(payload_json)
      `;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET payload_json = CASE
          WHEN NOT json_valid(payload_json) THEN payload_json
          WHEN json_type(payload_json, '$.title') = 'text'
            THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
          ELSE json_remove(payload_json, '$.feedback', '$.answers')
        END,
          last_error = NULL
        WHERE thread_id = ${threadId} AND status = 'failed' AND json_valid(payload_json)
      `;
      // Its v1 events then go with the imported-history prune, and no import refills it.
      yield* sql`
        UPDATE orchestration_v2_legacy_imports
        SET transcript_imported_at = ${now}
        WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
      `;
      // Last, because the new title is what marks the purge as done.
      yield* sql`
        UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE} WHERE thread_id = ${threadId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
        WHERE thread_id = ${threadId} AND json_valid(payload_json)
      `;
      return purged;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    const replaceDeletedThread: ProjectionMaintenanceV2Shape["replaceDeletedThread"] = (
      threadId,
      { clearSnapshots, write },
    ) =>
      purgeLock.withPermit(
        Effect.gen(function* () {
          const cleared = yield* Effect.gen(function* () {
            const purgeable = yield* purgeableThreads(threadId);
            if (!purgeable.some((thread) => thread.thread_id === threadId)) return false;
            const recorded = yield* sql<RecordedCheckpointScope>`
              SELECT scope_id AS id,
                json_extract(payload_json, '$.cwd') AS cwd,
                json_extract(payload_json, '$.repositoryPath') AS "repositoryPath"
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId}
            `.pipe(NodeSqliteClient.readOnly);
            if (!(yield* clearSnapshots(recorded))) return false;
            // After the refs: these rows are the only record of where they are, so a crash in
            // between leaves a deleted thread that the next restore or sweep can still clear.
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  DELETE FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${threadId}
                `;
                yield* sql`
                  DELETE FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE thread_id = ${threadId}
                `;
              }),
            );
            yield* purgeThread(threadId, Effect.void);
            const left = yield* sql`
              SELECT 1 WHERE ${sql.or(
                DELETED_THREAD_CONTENT_TABLES.map(
                  (table) =>
                    sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = ${threadId})`,
                ),
              )}
            `;
            return left.length === 0;
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectionMaintenanceError({ operation: "clear deleted thread", cause }),
            ),
          );
          return cleared ? Option.some(yield* write) : Option.none();
        }),
      );

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (
        betweenPages: Effect.Effect<void> = Effect.void,
        options: { readonly repairIndexes?: boolean } = {},
      ) {
        const repairIndexes = options.repairIndexes === true;
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH},
            ${LEGACY_RECEIPTS_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += yield* pruneEvents(
            throughSequence,
            head,
            betweenPages,
            repairIndexes,
          );
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedRowCount = yield* purgeThreads(undefined, betweenPages, repairIndexes);

        const receiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacyReceiptsThrough = read(LEGACY_RECEIPTS_THROUGH)?.last_sequence;
        const legacy = yield* pruneImportedLegacyHistory(
          head,
          Math.min(receiptRowId, legacyReceiptsThrough ?? receiptRowId),
          betweenPages,
          repairIndexes,
        );
        deletedEventCount += legacy.deletedEventCount;
        if (legacy.legacyReceiptsThrough !== legacyReceiptsThrough) {
          yield* writeMetadata(LEGACY_RECEIPTS_THROUGH, legacy.legacyReceiptsThrough, now);
        }

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({
      pruneEventStore,
      purgeDeletedThread,
      replaceDeletedThread,
    });
  }),
);
