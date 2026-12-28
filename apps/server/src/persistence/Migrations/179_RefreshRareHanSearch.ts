import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { requestMessageSearchRefresh } from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * The pair index now holds Han letters outside the Basic Multilingual Plane, as in 𠮷野. This only
 * marks the older messages, as migration 178 does; the running server reads them again.
 */
export default Effect.gen(function* () {
  yield* requestMessageSearchRefresh(yield* SqlClient.SqlClient);
});
