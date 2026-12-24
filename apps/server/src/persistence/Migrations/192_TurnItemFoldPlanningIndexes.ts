import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Upstream's 139, with only the index this fork reads. The definition stays upstream's, because
  // an adopted database already has the index under this name. The inline flag is never negative:
  // the predicate keeps every row, and only a read that names it can use the index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
      inline_work_output
    )
    WHERE inline_work_output >= 0
  `;
});
