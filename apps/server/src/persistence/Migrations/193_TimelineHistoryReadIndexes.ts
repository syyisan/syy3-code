import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Upstream's 161, with the two indexes of its 139 that these reads need. An adopted database has
// them under the same names, so the indexes stay and the counts are built again, exact either way.
// The bucket sizes match ORDINAL_FINE_BUCKET_SIZE and its neighbour in ProjectionStore.ts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  for (const event of ["insert", "update", "delete"]) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS orchestration_v2_turn_item_ordinal_buckets_${event}`);
  }
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_projection_turn_item_ordinal_buckets`;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, level, bucket)
    ) WITHOUT ROWID
  `;

  // Backfill fine buckets in one covering-index pass over turn_items, then roll up coarse buckets.
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id, level, bucket, item_count
    )
    SELECT thread_id, 2, ordinal >> 10, COUNT(*)
    FROM orchestration_v2_projection_turn_items
    GROUP BY thread_id, ordinal >> 10
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id, level, bucket, item_count
    )
    SELECT thread_id, 1, bucket >> 16, SUM(item_count)
    FROM orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE level = 2
    GROUP BY thread_id, bucket >> 16
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_update
    AFTER UPDATE OF thread_id, ordinal ON orchestration_v2_projection_turn_items
    WHEN old.thread_id IS NOT new.thread_id OR old.ordinal IS NOT new.ordinal
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
    END
  `;

  // The inline flag is never negative: the predicate keeps every row, and only a read that names it
  // can use this index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_window_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, type, status, node_id, inline_work_output
    )
    WHERE inline_work_output >= 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_root_idx
    ON orchestration_v2_projection_nodes(node_id, root_node_id)
    WHERE root_node_id IS NOT NULL
  `;
});
