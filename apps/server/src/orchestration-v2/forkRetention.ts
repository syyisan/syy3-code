import type * as SqlClient from "effect/sql/SqlClient";

export function runForkAncestry(sql: SqlClient.SqlClient, extraRoots = sql``) {
  return sql`shown_fork_ancestry(thread_id) AS MATERIALIZED (
    SELECT ${runForkSource(sql)}
    FROM orchestration_v2_projection_threads AS fork
    ${joinDamagedForkTransfers(sql)}
    WHERE fork.deleted_at IS NULL AND ${mayBeRunFork(sql)}
    ${extraRoots}
    UNION
    SELECT ${runForkSource(sql)}
    FROM shown_fork_ancestry AS shown
    JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
    ${joinDamagedForkTransfers(sql)}
    WHERE ${mayBeRunFork(sql)}
  )`;
}

export const joinDamagedForkTransfers = (sql: SqlClient.SqlClient) => sql`
  LEFT JOIN orchestration_v2_projection_context_transfers AS fork_transfer
    ON CASE WHEN json_valid(fork.payload_json)
      THEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
        AND json_type(fork.payload_json, '$.forkedFrom.threadId') IS NOT 'text'
      ELSE 1 END
    AND fork_transfer.type = 'fork' AND fork_transfer.target_thread_id = fork.thread_id
`;

export const mayBeRunFork = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(fork.payload_json)
    THEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
    ELSE 1 END
`;

// A NULL source means a live fork's ancestry could not be determined.
export const runForkSource = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(fork.payload_json) THEN
    CASE WHEN json_type(fork.payload_json, '$.forkedFrom.threadId') = 'text'
      THEN json_extract(fork.payload_json, '$.forkedFrom.threadId')
      ELSE fork_transfer.source_thread_id END
    ELSE fork_transfer.source_thread_id END
`;
