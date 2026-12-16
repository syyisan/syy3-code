import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE scheduled_tasks SET pending_outcome_updated_at = NULL
    WHERE pending_outcome_updated_at <> updated_at`;
  yield* sql`ALTER TABLE scheduled_tasks
    RENAME COLUMN pending_outcome_updated_at TO pending_outcome_schedule_stamp`;
});
