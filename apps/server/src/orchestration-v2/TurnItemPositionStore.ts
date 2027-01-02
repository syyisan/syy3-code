import {
  isKnownOrchestrationV2TurnItemType,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isTurnItemPositionStoreError = Schema.is(TurnItemPositionStoreError);

// The publication lane owns the undo log. A rollback gives back item assignments,
// never a range's high-water mark.
export const Undo = Context.Reference<Array<() => void> | undefined>(
  "t3/TurnItemPositionStore/Undo",
  { defaultValue: () => undefined },
);

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
    // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
    // `newest_run` puts an item with no run after the items of the newest run that left the queue.
    readonly placement?: "append" | "run_start" | "newest_run";
    // Keep an existing position even when it lies outside the run's range.
    readonly keepExisting?: boolean;
    readonly moveToEnd?: boolean;
  }) => Effect.Effect<number, TurnItemPositionStoreError>;
  /**
   * Read a cold range before taking the publication lane. Claim the slot under it. A claim throws
   * `TurnItemPositionStoreError` when the run's range has no free ordinal.
   */
  readonly prepare: (
    input: Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0],
  ) => Effect.Effect<() => number, TurnItemPositionStoreError>;
  readonly persisted: (item: OrchestrationV2TurnItem) => void;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    runOrdinal?: number,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

// The ordinals each run owns. Tests narrow it to fill a range.
export const RunWidth = Context.Reference<number>(
  "t3/orchestration-v2/TurnItemPositionStore/RunWidth",
  { defaultValue: () => 1_000_000 },
);

// Claims cannot read. Load a range's ordinals while this many slots are still left at its end.
const FULL_RANGE_MARGIN = 1_000;

export const positionInput = (
  item: OrchestrationV2TurnItem,
  runOrdinal: number | undefined,
  moveToEnd: boolean,
): Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0] => ({
  threadId: item.threadId,
  turnItemId: item.id,
  runId: item.runId,
  // Queued steers keep their submission order until their run starts (see Orchestrator).
  keepExisting: item.status === "pending",
  moveToEnd,
  ...(runOrdinal === undefined ? {} : { runOrdinal }),
  // A request that belongs to no run, its reply, and a failed delivery of that reply are
  // news. Clients would take a position ahead of the first run for history they have not
  // loaded, and drop it.
  ...(item.runId === null &&
  item.nodeId !== null &&
  (item.type === "approval_request" ||
    item.type === "user_input_request" ||
    item.type === "user_message" ||
    item.type === "error")
    ? { placement: "newest_run" as const }
    : {}),
});

interface Range {
  high: number;
  first: boolean;
  /** Each ordinal in use and whether this build knows its item. Loaded near the range's end. */
  taken: Map<number, boolean> | undefined;
}

interface Reservation {
  readonly ordinal: number;
  rolledBack: boolean;
}

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runWidth = yield* RunWidth;
    const baseOf = (ordinal: number) => Math.floor(ordinal / runWidth) * runWidth;

    const ranges = new Map<ThreadId, Map<number, Range>>();
    const positions = new Map<ThreadId, Map<TurnItemId, Reservation>>();

    // The first free ordinal above `floor`, or undefined when there is none before the next run's.
    const freeAbove = (taken: ReadonlyMap<number, boolean>, floor: number, last: number) => {
      for (let ordinal = floor + 1; ordinal <= last; ordinal++) {
        if (!taken.has(ordinal)) return ordinal;
      }
      return undefined;
    };

    // Past the range is the next run's, so fall back to a gap: after the latest item we know,
    // or else anywhere in the range.
    const gapIn = (taken: ReadonlyMap<number, boolean>, base: number, current?: number) => {
      const last = base + runWidth - 1;
      let lastKnown = base;
      for (const [ordinal, known] of taken) {
        if (known && ordinal !== current && ordinal > lastKnown) lastKnown = ordinal;
      }
      const free = freeAbove(taken, lastKnown, last);
      // Moving to the end never moves an item back: with no room after the latest item
      // we know, it stays where it is.
      if (current !== undefined) return lastKnown > current ? (free ?? current) : current;
      return free ?? freeAbove(taken, base, last);
    };

    const prepare: TurnItemPositionStoreV2Shape["prepare"] = Effect.fnUntraced(
      function* (input) {
        const { threadId, turnItemId, runId, placement, moveToEnd, keepExisting } = input;
        const undo = yield* Undo;
        const items = positions.get(threadId) ?? new Map<TurnItemId, Reservation>();
        positions.set(threadId, items);
        const thread = ranges.get(threadId) ?? new Map<number, Range>();
        ranges.set(threadId, thread);
        const run =
          input.runOrdinal ??
          (runId === null && placement !== "newest_run"
            ? null
            : ((yield* sql<{ readonly ordinal: number | null }>`
                SELECT MAX(ordinal) AS ordinal FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId}
                  AND ${placement === "newest_run" ? sql`status <> 'queued'` : sql`run_id = ${runId}`}
              `)[0]?.ordinal ?? null));
        const base = (run ?? 0) * runWidth;
        const last = base + runWidth - 1;
        // An in-memory reservation can be newer than the row. Recheck after every yield.
        const reserved = items.get(turnItemId);
        const seed =
          thread.has(base) && items.has(turnItemId)
            ? undefined
            : (yield* sql<{
                readonly existing: number | null;
                readonly high: number | null;
                readonly first: number;
              }>`
                SELECT
                  (SELECT ordinal FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}) AS existing,
                  (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
                    WHERE inline_work_output >= 0 AND thread_id = ${threadId}
                      AND ordinal BETWEEN ${base} AND ${last}) AS high,
                  EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
                    WHERE inline_work_output >= 0 AND thread_id = ${threadId}
                      AND ordinal = ${base}) AS first
              `)[0];
        const known = thread.get(base);
        const storedRows =
          known?.taken === undefined &&
          Math.max(known?.high ?? base, seed?.high ?? base) > last - FULL_RANGE_MARGIN
            ? yield* sql<{ readonly ordinal: number; readonly type: string }>`
                SELECT ordinal, type FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
                WHERE inline_work_output >= 0 AND thread_id = ${threadId}
                  AND ordinal BETWEEN ${base} AND ${last}
              `
            : undefined;
        return () => {
          const range = thread.get(base) ?? {
            high: seed?.high ?? base,
            first: !!seed?.first,
            taken: undefined,
          };
          thread.set(base, range);
          if (storedRows !== undefined && range.taken === undefined) {
            const taken = new Map<number, boolean>();
            for (const row of storedRows) {
              taken.set(
                row.ordinal,
                taken.get(row.ordinal) === true || isKnownOrchestrationV2TurnItemType(row.type),
              );
            }
            for (const { ordinal } of items.values()) {
              if (ordinal >= base && ordinal <= last) taken.set(ordinal, true);
            }
            range.taken = taken;
          }
          const prior = items.get(turnItemId);
          const existing =
            prior?.ordinal ??
            (reserved?.rolledBack ? undefined : reserved?.ordinal) ??
            seed?.existing ??
            undefined;
          const inRange = existing !== undefined && existing >= base && existing <= last;
          if (
            existing !== undefined &&
            (moveToEnd
              ? existing === range.high
              : keepExisting ||
                run === null ||
                (runId === null && input.runOrdinal === undefined) ||
                inRange)
          )
            return existing;
          const atStart = placement === "run_start" && !range.first;
          const ordinal = atStart
            ? base
            : range.high < last
              ? range.high + 1
              : gapIn(range.taken ?? new Map(), base, moveToEnd && inRange ? existing : undefined);
          if (ordinal === undefined) {
            throw new TurnItemPositionStoreError({
              threadId,
              turnItemId,
              cause: "The run's range has no free position.",
            });
          }
          if (ordinal === existing) return existing;
          range.high = Math.max(range.high, ordinal);
          if (atStart) range.first = true;
          range.taken?.set(ordinal, true);
          if (inRange) range.taken?.delete(existing);
          const reservation: Reservation = { ordinal, rolledBack: false };
          items.set(turnItemId, reservation);
          undo?.push(() => {
            reservation.rolledBack = true;
            if (items.get(turnItemId) !== reservation) return;
            if (prior === undefined) items.delete(turnItemId);
            else items.set(turnItemId, prior);
            if (atStart) range.first = false;
            range.taken?.delete(ordinal);
            if (inRange) range.taken?.set(existing, true);
          });
          return ordinal;
        };
      },
      (effect, { threadId, turnItemId }) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
          ),
        ),
    );
    const allocate: TurnItemPositionStoreV2Shape["allocate"] = (input) =>
      prepare(input).pipe(
        Effect.flatMap((claim) =>
          Effect.try({
            try: claim,
            catch: (cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({
                    threadId: input.threadId,
                    turnItemId: input.turnItemId,
                    cause,
                  }),
          }),
        ),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      prepare,
      persisted: (item) => {
        const items = positions.get(item.threadId);
        if (items?.get(item.id)?.ordinal === item.ordinal) items.delete(item.id);
        const range = ranges.get(item.threadId)?.get(baseOf(item.ordinal));
        if (range === undefined) return;
        range.high = Math.max(range.high, item.ordinal);
        range.taken?.set(item.ordinal, true);
      },
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, runOrdinal, moveToEnd = false) {
        return yield* allocate(positionInput(item, runOrdinal, moveToEnd)).pipe(
          Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })),
        );
      }),
    });
  }),
);
