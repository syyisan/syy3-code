import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  rebuildMessageSearch,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

// Upstream's thread triggers take a thread's messages out of the search indexes when it is
// archived, delegated, a workflow step or handed off, and put them back when that ends.
const UPSTREAM_THREAD_TRIGGERS = [
  "orchestration_v2_message_search_thread_exclude",
  "orchestration_v2_message_search_thread_include",
  "orchestration_v2_message_cjk_search_thread_exclude",
  "orchestration_v2_message_cjk_search_thread_include",
];

// Adoption records upstream's search migrations as run under the names this fork shares, so a
// database from upstream 0.1.14 or later keeps indexes without delegated, workflow-step and
// handed-off threads, and CJK pairs without 々, 〆 and 〇. Only upstream creates the thread
// triggers; a database without them is left alone, since the rebuild reads every message.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const left = yield* sql<{ readonly name: string }>`
    SELECT name FROM main.sqlite_master
    WHERE type = 'trigger' AND name IN ${sql.in(UPSTREAM_THREAD_TRIGGERS)}
  `;
  if (left.length === 0) return;

  // Dropped only together with the rebuild: without them nothing returns a thread's messages
  // to an index that upstream took them out of.
  for (const { name } of left) {
    yield* sql`DROP TRIGGER IF EXISTS main.${sql.literal(name)}`;
  }
  yield* recreateMessageSearchTriggers(sql);
  yield* rebuildMessageSearch(sql);
});
