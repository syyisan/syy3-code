import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Command reads look up a few runs' prompts. Through the run index they would visit every tool
  // row of those runs. Upstream's migration 139 serves this from a far larger index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_user_message_run_idx
    ON orchestration_v2_projection_turn_items(run_id)
    WHERE type = 'user_message'
  `;
});
