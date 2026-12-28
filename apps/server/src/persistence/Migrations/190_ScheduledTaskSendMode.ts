import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Databases upstream T3 Code wrote already have the columns, so adding them must not fail on a
// duplicate.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('scheduled_tasks')`).map(
      ({ name }) => name,
    ),
  );
  if (!columns.has("send_mode")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN send_mode TEXT NOT NULL DEFAULT 'queue'`;
  }
  if (!columns.has("last_run_queued")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_queued INTEGER NOT NULL DEFAULT 0`;
  }
});
