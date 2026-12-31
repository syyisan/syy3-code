import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { LIMIT_RECOVERY_RECONCILE_ID_PREFIX } from "./LimitRecoveryRequest.ts";

/**
 * True for a usage-limited run whose workflow no longer waits for it. The workflow may already do
 * the same work in another thread, or have been cancelled, so only a person may resume it.
 * Reads the thread as `t` and the run as `r`.
 */
export function workflowLetGoOfLimitedRun(sql: SqlClient.SqlClient): Statement.Fragment {
  const requestId = sql`json_extract(t.payload_json, '$.limitRecovery.requestId')`;
  const messageId = sql`json_extract(r.payload_json, '$.userMessageId')`;
  return sql`(
    (
      COALESCE(${messageId} LIKE 'workflow:%', 0)
      OR (
        json_extract(t.payload_json, '$.lineage.workflowStep') IS 1
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages message
          WHERE message.message_id = ${messageId}
            AND json_extract(message.payload_json, '$.createdBy') IS 'user'
        )
        -- The step may still owe its result from a turn that something woke. Its own turn is
        -- never waited past a failure.
        AND NOT EXISTS (
          SELECT 1 FROM workflow_steps step
          INNER JOIN workflow_runs workflow ON workflow.run_id = step.run_id
          WHERE step.status = 'running' AND step.thread_id = t.thread_id
            AND step.environment_id IS NULL AND step.turn_id IS NOT r.run_id
            AND workflow.ended_at IS NULL
        )
        -- A linked environment's workflow keeps its steps there. Only the turns it asked for,
        -- the first and those that owe a result, are known to end its wait.
        AND NOT (
          json_extract(t.payload_json, '$.linkOrigin') IS NOT NULL
          AND r.ordinal > 1
          AND json_extract(r.payload_json, '$.outputSchema') IS NULL
        )
      )
    )
    -- A person who asked for this resume, or for the one this run retries, still gets it.
    AND json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NULL
    AND NOT (
      json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
      AND json_extract(t.payload_json, '$.limitRecovery.autoResume') IS 1
      AND COALESCE(
        json_extract(t.payload_json, '$.limitRecovery.explicitResume'),
        -- Older servers did not record who asked.
        ${requestId} IS NOT NULL
          AND ${requestId} NOT LIKE 'limit-arm:%'
          AND ${requestId} NOT LIKE 'limit-resume:%'
          AND ${requestId} NOT LIKE '%:usage-limit-recovery:%'
          AND ${requestId} NOT LIKE ${`${LIMIT_RECOVERY_RECONCILE_ID_PREFIX}%`}
      )
    )
  )`;
}
