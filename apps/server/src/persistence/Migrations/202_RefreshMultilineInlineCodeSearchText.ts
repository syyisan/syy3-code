import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { requestMessageSearchRefresh } from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Search now keeps the escapes in inline code that runs over a line break, and reads a quote inside
 * code as its words. Only marks the older messages; the running server reads them again in pages,
 * as after migration 178. Upstream's rewrites them here instead, before the server starts.
 */
export default Effect.gen(function* () {
  yield* requestMessageSearchRefresh(yield* SqlClient.SqlClient);
});
