import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  pendingMessageSearchRefresh,
  refreshMessageSearchPage,
} from "../../orchestration-v2/messageSearchIndex.ts";
import { runMigrations } from "../Migrations.ts";

it.effect("has settled messages with multiline or quoted code read again after startup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 201 });
    const code = "Find `before\nold\\_東京\nafter`.";
    const stale = "Find `before\nold_東京\nafter`.";
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("message"),
      text: "東京",
      start: 0,
      end: 2,
      prefix: "",
      suffix: "",
    });
    const insert = (id: string, streaming: number, text: string, searchText: string | null) => sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
      ) VALUES (
        ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
      )
    `;
    const rows = sql`
      SELECT message_id, search_text, cjk_bigrams
      FROM orchestration_v2_projection_messages ORDER BY message_id
    `;
    yield* insert("code", 0, code, stale);
    yield* insert("quote", 0, `See \`${quote}\`.`, null);
    yield* insert("streaming", 1, code, stale);
    while (yield* refreshMessageSearchPage(sql));
    yield* sql`UPDATE orchestration_v2_projection_messages SET search_text = ${stale}, cjk_bigrams = NULL WHERE message_id = 'code'`;
    yield* sql`UPDATE orchestration_v2_projection_messages SET search_text = NULL, cjk_bigrams = NULL WHERE message_id = 'quote'`;
    const before = yield* rows;

    yield* runMigrations({ toMigrationInclusive: 202 });
    // Startup only marks them, however many there are.
    assert.deepStrictEqual(yield* rows, before);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 3);

    while (yield* refreshMessageSearchPage(sql));
    assert.deepStrictEqual(yield* rows, [
      { message_id: "code", search_text: null, cjk_bigrams: "東京" },
      { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
      { message_id: "streaming", search_text: stale, cjk_bigrams: null },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
