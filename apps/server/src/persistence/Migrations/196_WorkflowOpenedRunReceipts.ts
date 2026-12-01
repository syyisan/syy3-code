import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Upstream's 122. An adopted upstream database can hold the table without this id's ledger row.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_opened_run_receipts (
      workflow TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      PRIMARY KEY (workflow, idempotency_key)
    ) WITHOUT ROWID
  `;
});
