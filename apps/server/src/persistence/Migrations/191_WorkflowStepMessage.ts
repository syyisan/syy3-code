import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The message an agent step is about to send, known before the turn it starts.
// Upstream's 182. A database it wrote can have the column without the row, so check first.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('workflow_steps') WHERE name = 'message_id'
  `;
  if (column.length > 0) return;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN message_id TEXT`;
});
