import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  recreateMessageSearchThreadTriggers,
  recreateMessageSearchTriggers,
  requestMessageSearchRefresh,
} from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Search no longer lists delegated threads, workflow steps or threads moved away. The triggers hold
 * the condition, so they are made again; the running server takes the older messages of such threads
 * out in pages, as after migration 178. Upstream's rebuilds the index here instead.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* recreateMessageSearchThreadTriggers(sql);
  yield* recreateMessageSearchTriggers(sql);
  yield* requestMessageSearchRefresh(sql);
});
