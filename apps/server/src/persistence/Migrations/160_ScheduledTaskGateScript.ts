import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The shell command upstream T3 Code runs before each scheduled run, which starts only on exit 0.
// Databases upstream wrote already have the column, so adding it must not fail on a duplicate.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('scheduled_tasks') WHERE name = 'gate_script'
  `;
  if (column.length > 0) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT`;
});
