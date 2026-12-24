import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  recreateMessageSearchThreadTriggers,
  recreateMessageSearchTriggers,
  requestMessageSearchRefresh,
} from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Search now stores a message as it reads: links as their labels, Markdown escapes undone. Reading
 * every older message again can take minutes, so this only marks them; the running server refreshes
 * them in pages, and search serves the ones still waiting from what the index already holds.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // First, because the message triggers leave out unlisted threads only once these exist.
  yield* recreateMessageSearchThreadTriggers(sql);
  yield* recreateMessageSearchTriggers(sql);
  yield* requestMessageSearchRefresh(sql);
});
