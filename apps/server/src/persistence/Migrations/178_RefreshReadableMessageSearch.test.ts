import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  pendingMessageSearchRefresh,
  rebuildMessageSearch,
  refreshMessageSearchPage,
} from "../../orchestration-v2/messageSearchIndex.ts";
import * as MessageSearchRefresh from "../../orchestration-v2/MessageSearchRefresh.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";
const layer = Layer.fresh(
  ThreadSearch.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const insertThread = Effect.fn("insertThread")(function* (
  threadId: string,
  lineage: object = {},
  archivedAt: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT OR IGNORE INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES ('project:1', 'Project', '/tmp/project', '[]', ${at}, ${at})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, payload_json
    ) VALUES (
      ${threadId}, 'project:1', 'Untitled', 'codex', 'full-access', 'default', ${at}, ${at},
      ${archivedAt}, ${JSON.stringify({ createdAt: at, lineage })}
    )
  `;
});

/** A message as the build before migration 178 stored it. */
const insertMessage = (
  id: string,
  text: string,
  stored: { readonly searchText?: string; readonly pairs?: string } = {},
  threadId = `thread:${id}`,
) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json,
        search_text, cjk_bigrams
      ) VALUES (
        ${id}, ${threadId}, 'user', 0, ${at}, ${at}, ${JSON.stringify({ text })},
        ${stored.searchText ?? null}, ${stored.pairs ?? null}
      )
    `,
  );

const found = (query: string) =>
  Effect.gen(function* () {
    const { search } = yield* ThreadSearch.ThreadSearch;
    const { matches } = yield* search({ query });
    return matches.map((match) => match.threadId.replace("thread:", "")).toSorted();
  });

/** Everything search stores, so two databases or two runs can be compared. */
const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    messages: yield* sql`
      SELECT rowid, message_id, search_text, cjk_bigrams
      FROM orchestration_v2_projection_messages ORDER BY rowid
    `,
    trigrams: yield* sql`SELECT rowid FROM orchestration_v2_message_search ORDER BY rowid`,
    pairs: yield* sql`SELECT rowid FROM orchestration_v2_message_cjk_search ORDER BY rowid`,
    triggers: yield* sql`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%' ORDER BY name
    `,
    pending: yield* pendingMessageSearchRefresh(sql),
  };
});

const messages = [
  ["escaped", String.raw`\*done\* with snake\_case\_name`],
  ["label", String.raw`see [\_\_init\_\_.py](src/__init__.py)`],
  ["spaces", "read [the notes](<docs/my notes.md>)"],
  ["title", "open [港の灯台](docs/lighthouse.md 'Harbor (old)')"],
  ["image", "![構成図 overview](https://example.com/diagram.png)"],
  ["bare-url", "https://example.com/guide?page=2"],
  ["linked-url", "[https://example.com/faq](https://example.com/faq)"],
  ["two-letter", "[部署](a.md)の一覧", "部署 署の の一 一覧"],
  ["marks", "人々は〆切の〇〇を待つ", "人々 々は は〆 〆切 切の の〇 〇〇 〇を を待 待つ"],
  ["decomposed", "ハ\u3099ックアッフ\u309aの設定", "バッ ック クア アッ ップ プの の設 設定"],
  ["code", "```\nconst path = a\\_b[0](c);\n```\nafter the fence"],
  ["broken", "a [broken `label](no-end and \\"],
] as const;

const insertMessages = Effect.forEach(
  messages,
  ([id, text, pairs]) =>
    Effect.andThen(
      insertThread(`thread:${id}`),
      insertMessage(id, text, pairs === undefined ? {} : { pairs }),
    ),
  { discard: true },
);

const expectedHits = [
  ["*done*", ["escaped"]],
  ["snake_case_name", ["escaped"]],
  ["__init__", ["label"]],
  ["the notes", ["spaces"]],
  ["灯台", ["title"]],
  ["構成図", ["image"]],
  ["example.com/guide", ["bare-url"]],
  ["example.com/faq", ["linked-url"]],
  ["部署", ["two-letter"]],
  ["人々", ["marks"]],
  ["〆切", ["marks"]],
  ["〇〇", ["marks"]],
  ["バックアップ", ["decomposed"]],
  ["設定", ["decomposed"]],
  ["a\\_b[0](c)", ["code"]],
  ["broken", ["broken"]],
] as const;

const assertHits = (stage: string) =>
  Effect.forEach(
    expectedHits,
    ([query, ids]) =>
      Effect.map(found(query), (hits) => assert.deepEqual(hits, [...ids], `${stage}: ${query}`)),
    { discard: true },
  );

it.effect(
  "reads older messages again in the background and is the same however often it runs",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 177 });
      yield* insertMessages;
      assert.deepEqual(yield* found("snake_case_name"), []);

      yield* runMigrations({ toMigrationInclusive: 178 });
      assert.equal(yield* pendingMessageSearchRefresh(sql), messages.length);
      // What the older index already found stays findable until the refresh reaches it.
      for (const query of ["部署", "人々", "〆切", "〇〇", "バックアップ", "example.com/guide"]) {
        assert.lengthOf(yield* found(query), 1, `pending: ${query}`);
      }

      assert.isFalse(yield* refreshMessageSearchPage(sql));
      yield* assertHits("refreshed");
      const once = yield* stored;
      assert.equal(once.pending, 0);

      yield* runMigrations({ toMigrationInclusive: 178 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 178`;
      yield* runMigrations({ toMigrationInclusive: 178 });
      while (yield* refreshMessageSearchPage(sql));
      assert.deepEqual(yield* stored, once);
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* stored, once);
      yield* assertHits("rebuilt");
    }).pipe(Effect.provide(layer)),
);

it.effect("leaves nothing to refresh in an empty database", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 178 });
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
    assert.isFalse(yield* refreshMessageSearchPage(sql));
    yield* insertThread("thread:new");
    yield* insertMessage("new", "a new lighthouse");
    assert.deepEqual(yield* found("lighthouse"), ["new"]);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
  }).pipe(Effect.provide(layer)),
);

const PAGES = 3;
const insertPages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertThread("thread:pages");
  yield* sql`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${PAGES * 100 - 50})
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    )
    SELECT 'page-' || i, 'thread:pages', 'assistant', 0, ${at}, ${at},
      json_object('text', 'step\\_' || i || ' [部署' || i || '](a.md)')
    FROM n
  `;
});

it.effect("continues after a stop at any page, and a page that fails changes nothing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-refresh-" });
    // Each open is a new start of the server on the same file.
    const open = <A, E, R>(file: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/${file}` })));

    const expected = yield* open(
      "whole.sqlite",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 177 });
        yield* insertPages;
        yield* runMigrations({ toMigrationInclusive: 178 });
        while (yield* refreshMessageSearchPage(sql));
        return yield* stored;
      }),
    );
    assert.equal(expected.pending, 0);

    yield* open(
      "stopped.sqlite",
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 177 });
        yield* insertPages;
      }),
    );
    // Stopped inside migration 178: nothing of it stays, and the next start runs it again.
    yield* open(
      "stopped.sqlite",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const before = yield* stored;
        yield* sql`
          CREATE TRIGGER stop_migration BEFORE INSERT ON orchestration_v2_projection_metadata
          BEGIN SELECT RAISE(ABORT, 'stopped'); END
        `;
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(runMigrations({ toMigrationInclusive: 178 }))),
        );
        yield* sql`DROP TRIGGER stop_migration`;
        assert.deepEqual(yield* stored, before);
      }),
    );
    for (let page = 0; page < PAGES; page += 1) {
      yield* open(
        "stopped.sqlite",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 178 });
          const before = yield* stored;
          assert.isAbove(before.pending, 0);
          // Fails once the page has written its messages, at the last statement before its commit.
          yield* sql`
            CREATE TRIGGER stop_update BEFORE UPDATE ON orchestration_v2_projection_metadata
            BEGIN SELECT RAISE(ABORT, 'stopped'); END
          `;
          yield* sql`
            CREATE TRIGGER stop_delete BEFORE DELETE ON orchestration_v2_projection_metadata
            BEGIN SELECT RAISE(ABORT, 'stopped'); END
          `;
          assert.isTrue(Exit.isFailure(yield* Effect.exit(refreshMessageSearchPage(sql))));
          yield* sql`DROP TRIGGER stop_update`;
          yield* sql`DROP TRIGGER stop_delete`;
          assert.deepEqual(yield* stored, before);
          assert.equal(yield* refreshMessageSearchPage(sql), page < PAGES - 1);
        }),
      );
    }
    yield* open(
      "stopped.sqlite",
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 178 });
        assert.deepEqual(yield* stored, expected);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("the server's refresh reads every page and stops", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertPages;
    yield* runMigrations({ toMigrationInclusive: 178 });
    yield* MessageSearchRefresh.run();
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
    assert.deepEqual(yield* found("step_1"), ["pages"]);
    assert.deepEqual(
      yield* sql`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
        WHERE search_text IS NULL
      `,
      [{ count: 0 }],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a message rewritten between a page's read and its write", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertThread("thread:edited");
    yield* insertMessage("first", String.raw`first\_name`, {}, "thread:edited");
    yield* insertMessage("edited", String.raw`old\_name`, {}, "thread:edited");
    yield* runMigrations({ toMigrationInclusive: 178 });
    // Rewrites the second message once the page, which has read both, writes the first.
    yield* sql.unsafe(`
      CREATE TRIGGER edit_between AFTER UPDATE OF search_text ON orchestration_v2_projection_messages
      WHEN new.message_id = 'first'
      BEGIN
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_object('text', 'new\\_name'), search_text = 'new_name'
        WHERE message_id = 'edited';
      END
    `);
    assert.isFalse(yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* found("first_name"), ["edited"]);
    assert.deepEqual(yield* found("new_name"), ["edited"]);
    assert.deepEqual(yield* found("old_name"), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("indexes only threads search lists, and puts one back when it is listed again", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertThread("thread:open");
    yield* insertThread("thread:archived", {}, at);
    yield* insertThread("thread:subagent", { relationshipToParent: "subagent" });
    yield* insertThread("thread:side", { sideChat: true });
    for (const id of ["open", "archived", "subagent", "side"]) {
      yield* insertMessage(id, "[灯台](a.md) lighthouse", { pairs: "灯台" });
    }
    const indexed = Effect.gen(function* () {
      return [
        (yield* sql`SELECT rowid FROM orchestration_v2_message_search ORDER BY rowid`).map(
          (row) => row.rowid,
        ),
        (yield* sql`SELECT rowid FROM orchestration_v2_message_cjk_search ORDER BY rowid`).map(
          (row) => row.rowid,
        ),
      ];
    });
    assert.deepEqual(yield* found("lighthouse"), ["open"]);
    yield* runMigrations({ toMigrationInclusive: 178 });
    assert.deepEqual(yield* found("lighthouse"), ["open"]);
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* indexed, [[1], [1]]);
    assert.deepEqual(yield* found("lighthouse"), ["open"]);

    yield* sql`
      UPDATE orchestration_v2_projection_threads SET archived_at = NULL
      WHERE thread_id = 'thread:archived'
    `;
    assert.deepEqual(yield* indexed, [
      [1, 2],
      [1, 2],
    ]);
    assert.deepEqual(yield* found("灯台"), ["archived", "open"]);
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET deleted_at = ${at}
      WHERE thread_id = 'thread:open'
    `;
    assert.deepEqual(yield* indexed, [[2], [2]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts over after a rebuild renumbered the messages still waiting", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertPages;
    yield* runMigrations({ toMigrationInclusive: 178 });
    assert.isTrue(yield* refreshMessageSearchPage(sql));
    yield* sql`UPDATE orchestration_v2_projection_messages SET rowid = rowid + 1000`;
    yield* rebuildMessageSearch(sql);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 1000 + PAGES * 100 - 50);
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* found("step_1"), ["pages"]);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("tries a failed page again at growing intervals, and logs the failure once", () => {
  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertPages;
    yield* runMigrations({ toMigrationInclusive: 178 });
    yield* sql`
      CREATE TRIGGER stop_refresh BEFORE UPDATE ON orchestration_v2_projection_metadata
      BEGIN SELECT RAISE(ABORT, 'locked'); END
    `;
    const refresh = yield* Effect.forkChild(MessageSearchRefresh.run());
    yield* TestClock.adjust("1 hour");
    assert.lengthOf(warnings, 1);
    assert.isAbove(yield* pendingMessageSearchRefresh(sql), 0);

    yield* sql`DROP TRIGGER stop_refresh`;
    // The longest interval, so no failure postpones the next try past it.
    yield* TestClock.adjust("5 minutes");
    yield* Fiber.join(refresh);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
    assert.deepEqual(yield* found("step_1"), ["pages"]);
    assert.lengthOf(warnings, 1);
  }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
});

it.effect("ends a page at about 1 MB, and gives a larger message a page of its own", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertThread("thread:large");
    for (const [index, kilobytes] of [400, 400, 1_500, 400, 400, 400].entries()) {
      yield* insertMessage(
        `large-${index + 1}`,
        String.raw`part\_${index + 1} ` + "x".repeat(kilobytes * 1_000),
        {},
        "thread:large",
      );
    }
    yield* runMigrations({ toMigrationInclusive: 178 });
    const marks: number[] = [];
    do marks.push(yield* pendingMessageSearchRefresh(sql));
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(marks, [6, 4, 3, 2]);
    assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
    assert.deepEqual(
      yield* sql`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
        WHERE search_text LIKE 'part_%' AND instr(search_text, char(92)) = 0
      `,
      [{ count: 6 }],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("refreshes a message that holds an unpaired surrogate", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertThread("thread:surrogate");
    yield* insertMessage("surrogate", "cut \ud83d here\\_after");
    yield* runMigrations({ toMigrationInclusive: 178 });
    while (yield* refreshMessageSearchPage(sql));
    assert.deepEqual(yield* found("here_after"), ["surrogate"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a rebuild before migration 178 keeps the threads an older build can list again", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* insertThread("thread:archived", {}, at);
    yield* insertMessage("before", "灯台 lighthouse", { pairs: "灯台" }, "thread:archived");
    yield* rebuildMessageSearch(sql);
    yield* insertMessage("after", "灯台 lighthouse", { pairs: "灯台" }, "thread:archived");
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL`;
    const { trigrams, pairs } = yield* stored;
    assert.deepEqual(trigrams, [{ rowid: 1 }, { rowid: 2 }]);
    assert.deepEqual(pairs, [{ rowid: 1 }, { rowid: 2 }]);
  }).pipe(Effect.provide(layer)),
);
