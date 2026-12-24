import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  pendingMessageSearchRefresh,
  rebuildMessageSearch,
  refreshMessageSearchPage,
} from "../../orchestration-v2/messageSearchIndex.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";
const layer = Layer.fresh(
  ThreadSearch.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
const text = "wolverine の部署 と 〆切";
const pairs = "の部 部署 〆切";

const threads = [
  ["listed", {}],
  ["returning", { handoff: { state: "failed" } }],
  ["delegated", { delegatedFrom: { environmentId: "environment:a", threadId: "a", title: "A" } }],
  ["step", { lineage: { relationshipToParent: "fork", workflowStep: true } }],
  ["moved", { handoff: { state: "departed" } }],
] as const;

const insertThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES ('project:1', 'Project', '/tmp/project', '[]', ${at}, ${at})
  `;
  for (const [id, payload] of threads) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${id}, 'project:1', 'Untitled', 'codex', 'full-access', 'default', ${at}, ${at},
        ${JSON.stringify({ createdAt: at, lineage: {}, ...payload })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
      ) VALUES (${`message:${id}`}, ${id}, 'user', 0, ${at}, ${at}, ${JSON.stringify({ text })}, ${pairs})
    `;
  }
});

/** The indexes and triggers as the build before migration 181 left them. */
const restoreOlderIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const triggers = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%'
  `;
  for (const trigger of triggers) {
    const older = trigger.sql.replace(
      /\s+OR json_\w+\([^)]*'\$\.(?:lineage\.workflowStep|delegatedFrom|handoff\.state)'\) IS (?:1|'\w+')/g,
      "",
    );
    assert.notMatch(older, /workflowStep|delegatedFrom|handoff/);
    yield* sql`DROP TRIGGER ${sql.literal(trigger.name)}`;
    yield* sql.unsafe(older);
  }
});

const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const indexed = (index: string) =>
    Effect.map(
      sql<{ readonly id: string }>`
        SELECT messages.thread_id AS id FROM ${sql.literal(index)} AS search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = search.rowid
        ORDER BY search.rowid
      `,
      (rows) => rows.map((row) => row.id),
    );
  return {
    trigrams: yield* indexed("orchestration_v2_message_search"),
    pairs: yield* indexed("orchestration_v2_message_cjk_search"),
    triggers: yield* sql`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%' ORDER BY name
    `,
  };
});

const assertFound = (expected: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { search } = yield* ThreadSearch.ThreadSearch;
    for (const query of ["wolverine", "部署", "〆切"]) {
      const { matches } = yield* search({ query });
      assert.deepEqual(matches.map((match) => match.threadId).toSorted(), [...expected], query);
    }
  });

it.effect("takes threads search no longer lists out of an older index, however often it runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 180 });
    yield* restoreOlderIndex;
    yield* insertThreads;
    const everyThread = threads.map(([id]) => id);
    assert.deepEqual((yield* stored).trigrams, everyThread);
    assert.deepEqual((yield* stored).pairs, everyThread);

    yield* runMigrations({ toMigrationInclusive: 181 });
    // Search is right at once; the refresh only makes the index smaller.
    assert.equal(yield* pendingMessageSearchRefresh(sql), threads.length);
    yield* assertFound(["listed", "returning"]);
    while (yield* refreshMessageSearchPage(sql));
    const once = yield* stored;
    assert.deepEqual(once.trigrams, ["listed", "returning"]);
    assert.deepEqual(once.pairs, ["listed", "returning"]);
    yield* assertFound(["listed", "returning"]);

    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 181`;
    yield* runMigrations({ toMigrationInclusive: 181 });
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* stored, once);
    yield* rebuildMessageSearch(sql);
    assert.deepEqual(yield* stored, once);

    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.handoff') WHERE thread_id = 'moved'
    `;
    yield* assertFound(["listed", "moved", "returning"]);

    // One unreadable message must not keep its thread from coming back.
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES ('message:unreadable', 'delegated', 'user', 0, ${at}, ${at}, '{')
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.delegatedFrom') WHERE thread_id = 'delegated'
    `;
    assert.include((yield* stored).trigrams, "delegated");
    assert.include((yield* stored).pairs, "delegated");
  }).pipe(Effect.provide(layer)),
);
