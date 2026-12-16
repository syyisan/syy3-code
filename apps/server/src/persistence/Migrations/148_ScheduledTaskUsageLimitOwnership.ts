import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// pending_outcome_updated_at is the updated_at the run's completion wrote: a later edit moves
// updated_at, so a usage limit that arrives after it cannot overwrite the edit's schedule.
// usage_limit_thread_id and usage_limit_run_id name the turn a postponement took over, so the
// thread's own auto-resume leaves that turn alone.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN pending_outcome_updated_at TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN usage_limit_thread_id TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN usage_limit_run_id TEXT`;
});
