import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-10-06T00:00:00.000Z";
const PNG_BASE64 = Buffer.alloc(3_000, 7).toString("base64");

function toolPayload(id: string) {
  return {
    id,
    threadId: "thread-1",
    runId: null,
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: updatedAt,
    completedAt: updatedAt,
    updatedAt,
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/tmp/shot.png" },
    output: { type: "image", file: { base64: PNG_BASE64, type: "image/png" } },
  };
}

layer("154_StripStoredToolOutputImageBytes", (it) => {
  it.effect("strips every stored image across pages inserted out of id order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 153 });
      // More than one 200-row page, with ids descending so rowid order is the reverse of id order.
      const count = 450;
      for (let index = count; index > 0; index -= 1) {
        const id = `item-${String(index).padStart(4, "0")}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, 'thread-1', ${index}, 'dynamic_tool', 'completed', ${updatedAt},
            ${JSON.stringify(toolPayload(id))}
          )
        `;
      }

      yield* runMigrations({ toMigrationInclusive: 154 });

      const [remaining] = yield* sql<{ readonly total: number; readonly withBytes: number }>`
        SELECT COUNT(*) AS total, SUM(instr(payload_json, ${PNG_BASE64}) > 0) AS withBytes
        FROM orchestration_v2_projection_turn_items
      `;
      assert.deepStrictEqual(remaining, { total: count, withBytes: 0 });
    }),
  );
});

const atPath = "@/workspace/shot.png";
const piContent = { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] };

function atPathPayload(id: string, driver: string | null, input: unknown) {
  return {
    ...toolPayload(id),
    nativeItemRef: driver === null ? null : { driver, nativeId: id, strength: "strong" },
    toolName: "read",
    input,
    output: piContent,
    viewedImagePath: atPath,
  };
}

layer("154_StripStoredToolOutputImageBytes @-prefixed paths", (it) => {
  it.effect("normalizes Pi paths before stripping and keeps bytes it cannot judge", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 153 });
      const items = [
        atPathPayload("pi", "pi", { path: atPath }),
        atPathPayload("omp", "omp", { file_path: atPath }),
        atPathPayload("literal", "claudeAgent", { file_path: atPath }),
        atPathPayload("no-input-path", "pi", {}),
        atPathPayload("no-driver", null, { path: atPath }),
      ];
      for (const item of items) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${item.id}, 'thread-1', 1, 'dynamic_tool', 'completed', ${updatedAt},
            ${JSON.stringify(item)}
          )
        `;
      }

      yield* runMigrations({ toMigrationInclusive: 154 });

      const rows = yield* sql<{
        readonly id: string;
        readonly path: string;
        readonly withBytes: number;
      }>`
        SELECT
          turn_item_id AS id,
          json_extract(payload_json, '$.viewedImagePath') AS path,
          instr(payload_json, ${PNG_BASE64}) > 0 AS "withBytes"
        FROM orchestration_v2_projection_turn_items
        ORDER BY rowid
      `;
      assert.deepStrictEqual(
        rows.map((row) => ({ ...row })),
        [
          { id: "pi", path: "/workspace/shot.png", withBytes: 0 },
          { id: "omp", path: "/workspace/shot.png", withBytes: 0 },
          { id: "literal", path: atPath, withBytes: 0 },
          { id: "no-input-path", path: atPath, withBytes: 1 },
          { id: "no-driver", path: atPath, withBytes: 1 },
        ],
      );
    }),
  );
});
