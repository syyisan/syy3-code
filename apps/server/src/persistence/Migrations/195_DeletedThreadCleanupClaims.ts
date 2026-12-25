import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// EffectOutbox.enqueue marks the cleanup of deleted threads, so a claim can find other work
// without reading a large deletion's whole backlog.
// Upstream's 183. Runs again without failing where the column exists but the ledger row does not.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_effect_outbox')
    WHERE name = 'deleted_thread_cleanup'
  `;
  if (column.length === 0) {
    yield* sql`
      ALTER TABLE orchestration_v2_effect_outbox
      ADD COLUMN deleted_thread_cleanup INTEGER NOT NULL DEFAULT 0
    `;
  }
  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET deleted_thread_cleanup = 1
    WHERE status IN ('pending', 'running')
      AND effect_type IN (
        'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
        'attachment.cleanup', 'thread-content.purge'
      )
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS purge
        WHERE purge.thread_id = orchestration_v2_effect_outbox.thread_id
          AND purge.status IN ('pending', 'running')
          AND purge.effect_type = 'thread-content.purge'
      )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_claim_live_idx
    ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
    WHERE status = 'pending' AND deleted_thread_cleanup = 0
  `;
});
