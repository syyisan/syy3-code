import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE scheduled_task_consumed_usage_limits (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, run_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT OR IGNORE INTO scheduled_task_consumed_usage_limits (thread_id, run_id)
    SELECT usage_limit_thread_id, usage_limit_run_id
    FROM scheduled_tasks
    WHERE usage_limit_message IS NULL
      AND usage_limit_thread_id IS NOT NULL AND usage_limit_run_id IS NOT NULL
  `;
  yield* sql`
    UPDATE scheduled_tasks
    SET usage_limit_thread_id = NULL, usage_limit_run_id = NULL
    WHERE usage_limit_message IS NULL AND usage_limit_run_id IS NOT NULL
  `;
  yield* sql`
    DELETE FROM orchestration_command_receipts AS receipt
    WHERE receipt.command_id GLOB 'limit-resume:*'
      AND receipt.command_type = 'message.dispatch' AND receipt.status = 'accepted'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_events event
        WHERE event.command_id = receipt.command_id AND event.application_event_version = 2
      )
  `;
});
