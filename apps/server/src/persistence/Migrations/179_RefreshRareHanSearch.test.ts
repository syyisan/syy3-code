import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  pendingMessageSearchRefresh,
  refreshMessageSearchPage,
} from "../../orchestration-v2/messageSearchIndex.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";
const layer = Layer.fresh(
  ThreadSearch.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const found = Effect.fn("found")(function* (query: string) {
  const { search } = yield* ThreadSearch.ThreadSearch;
  return (yield* search({ query })).matches.map((match) => String(match.messageId));
});

const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    messages: yield* sql`
      SELECT message_id, cjk_bigrams FROM orchestration_v2_projection_messages ORDER BY rowid
    `,
    pairs: yield* sql`SELECT rowid FROM orchestration_v2_message_cjk_search ORDER BY rowid`,
    pending: yield* pendingMessageSearchRefresh(sql),
  };
});

it.effect("adds the pairs of rarer Han letters to older messages in the background", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 178 });
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('project:1', 'Project', '/tmp/project', '[]', ${at}, ${at})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        'thread:1', 'project:1', 'Untitled', 'codex', 'full-access', 'default', ${at}, ${at},
        ${JSON.stringify({ createdAt: at, lineage: {} })}
      )
    `;
    // As the build before migration 179 stored them, without the pairs that hold 𠮷.
    for (const [id, text, pairs] of [
      ["rare", "新𠮷野家の丼", "野家 家の の丼"],
      ["emoji", "部署 🚀", "部署"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        ) VALUES (${id}, 'thread:1', 'user', 0, ${at}, ${at}, ${JSON.stringify({ text })}, ${pairs})
      `;
    }

    yield* runMigrations();
    assert.equal(yield* pendingMessageSearchRefresh(sql), 2);
    // Until the refresh ends, such a word is looked for in the newest messages, as before.
    assert.deepEqual(yield* found("𠮷野"), ["rare"]);
    assert.deepEqual(yield* found("部署"), ["emoji"]);

    while (yield* refreshMessageSearchPage(sql));
    const once = yield* stored;
    assert.deepEqual(once, {
      messages: [
        { message_id: "rare", cjk_bigrams: "新𠮷 𠮷野 野家 家の の丼" },
        { message_id: "emoji", cjk_bigrams: "部署" },
      ],
      pairs: [{ rowid: 1 }, { rowid: 2 }],
      pending: 0,
    });
    assert.deepEqual(yield* found("𠮷野"), ["rare"]);

    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 179`;
    yield* runMigrations();
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* stored, once);
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves nothing to refresh in an empty database", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    assert.equal(yield* pendingMessageSearchRefresh(yield* SqlClient.SqlClient), 0);
  }).pipe(Effect.provide(layer)),
);
