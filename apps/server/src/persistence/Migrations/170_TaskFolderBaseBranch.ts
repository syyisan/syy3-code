import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Databases upstream wrote may already have the column, so adding it must not fail on a duplicate.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('task_folders') WHERE name = 'base_branch'
  `;
  if (column.length > 0) return;
  yield* sql`ALTER TABLE task_folders ADD COLUMN base_branch TEXT`;
});
