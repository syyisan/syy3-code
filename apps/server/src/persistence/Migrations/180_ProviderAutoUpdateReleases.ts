import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A database adopted from upstream before this migration came here already has the table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_auto_update_releases (
      installation TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      install_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    )
  `;
});
