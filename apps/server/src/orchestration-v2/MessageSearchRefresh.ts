import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import { pendingMessageSearchRefresh, refreshMessageSearchPage } from "./messageSearchIndex.ts";

const RETRY_FIRST_MS = 1_000;
const RETRY_LONGEST_MS = 5 * 60_000;

/**
 * Finishes the refresh migration 178 asked for while the server runs. Each page commits its own
 * progress, so a restart continues with the next one. A page that fails, as when another process
 * holds the write lock or the disk is full, is tried again; search serves the older text until then.
 */
export const run = Effect.fn("MessageSearchRefresh.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  let retryMs = 0;
  // Only the first failure in a row is logged, so one that lasts does not fill the log.
  const orRetry = <A, E>(attempt: Effect.Effect<A, E>) =>
    attempt.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          retryMs = 0;
        }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          if (retryMs === 0) {
            yield* Effect.logWarning("Message search refresh failed; trying again", { cause });
          }
          retryMs = Math.min(Math.max(retryMs * 2, RETRY_FIRST_MS), RETRY_LONGEST_MS);
          yield* Effect.sleep(retryMs);
          return null;
        }),
      ),
    );

  let pending: number | null = null;
  while (pending === null) pending = yield* orRetry(pendingMessageSearchRefresh(sql));
  if (pending === 0) return;
  yield* Effect.logInfo("Refreshing the message search index in the background");
  while (true) {
    const started = yield* Clock.monotonicTimeNanos;
    const more = yield* orRetry(refreshMessageSearchPage(sql));
    if (more === false) break;
    // Rest as long as the page took, so turns get the writer at least every other page.
    if (more) yield* Effect.sleep(Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000);
  }
  yield* Effect.logInfo("Refreshed the message search index");
});

export const layer = Layer.effectDiscard(forkParked(run().pipe(Effect.withTracerEnabled(false))));
