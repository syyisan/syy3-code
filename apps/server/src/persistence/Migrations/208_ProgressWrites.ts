import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Adoption can drop the ledger row of a migration upstream already ran.
  const added = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_threads')
    WHERE name = 'last_sequence'
  `;
  if (added.length === 0) {
    yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN last_sequence INTEGER NOT NULL DEFAULT 0`;
  }
  // Saved progress counts here but never reaches the event log, so an existing head can be higher.
  yield* sql`
    UPDATE orchestration_v2_projection_threads SET last_sequence = MAX(last_sequence, COALESCE((
      SELECT MAX(sequence) FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = orchestration_v2_projection_threads.thread_id
    ), 0))
  `;

  yield* sql`DROP TABLE IF EXISTS orchestration_v2_turn_item_positions`;
});
