import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import { pendingMessageSearchRefresh, refreshMessageSearchPage } from "./messageSearchIndex.ts";

/**
 * Finishes the refresh migration 178 asked for while the server runs. Each page commits its own
 * progress, so a restart continues with the next one.
 */
export const run = Effect.fn("MessageSearchRefresh.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if ((yield* pendingMessageSearchRefresh(sql)) === 0) return;
  yield* Effect.logInfo("Refreshing the message search index in the background");
  while (true) {
    const started = yield* Clock.monotonicTimeNanos;
    if (!(yield* refreshMessageSearchPage(sql))) break;
    // Rest as long as the page took, so turns get the writer at least every other page.
    yield* Effect.sleep(Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000);
  }
  yield* Effect.logInfo("Refreshed the message search index");
});

export const layer = Layer.effectDiscard(
  forkParked(
    run().pipe(
      // The mark stays, so the next start continues; search keeps serving the older text until then.
      Effect.catch((cause) => Effect.logWarning("Message search refresh stopped", { cause })),
      Effect.withTracerEnabled(false),
    ),
  ),
);
