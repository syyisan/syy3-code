import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A run that hit a usage limit waits in next_run_at for the limit to lift. The message marks
// the wait; the attempts count retries chosen without a known reset time.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN usage_limit_message TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN usage_limit_attempts INTEGER NOT NULL DEFAULT 0`;
});
