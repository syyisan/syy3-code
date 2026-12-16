import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export function usageLimitRetryClaimExists(
  sql: SqlClient.SqlClient,
  claimSource: "scheduled-task" | "thread",
  threadId: string | Statement.Fragment,
  runId: string | Statement.Fragment,
) {
  // Both writers check for the opposite claim in the same SQLite write as their own.
  if (claimSource === "scheduled-task") {
    return sql`EXISTS (
      SELECT 1 FROM scheduled_tasks postponed
      WHERE postponed.usage_limit_thread_id = ${threadId}
        AND postponed.usage_limit_run_id = ${runId}
      UNION ALL
      SELECT 1 FROM scheduled_task_consumed_usage_limits consumed
      WHERE consumed.thread_id = ${threadId} AND consumed.run_id = ${runId}
    )`;
  }
  return sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs continuation
    WHERE continuation.thread_id = ${threadId}
      AND json_extract(continuation.payload_json, '$.usageLimitContinuationOfRunId') = ${runId}
  )`;
}
