import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The thread whose agent scheduled a task.
// Upstream's 178. A database it wrote can have the column without the row, so check first.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('scheduled_tasks') WHERE name = 'created_from_json'
  `;
  if (column.length > 0) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN created_from_json TEXT`;
});
