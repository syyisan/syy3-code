import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { migrationManifest } from "@t3tools/shared/databaseMigrationHistory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../orchestration-v2/deferredCommandMessage.ts";
import { pendingMessageSearchRefresh } from "../orchestration-v2/messageSearchIndex.ts";
import * as MessageSearchRefresh from "../orchestration-v2/MessageSearchRefresh.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { listDueTasks } from "../scheduledTasks/ScheduledTaskService.ts";
import { hasPendingMigrations, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const at = "2026-01-01T00:00:00.000Z";
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:main");
const runId = RunId.make("run:main:1");
const HANDOFF = encodeJson({
  state: "departed",
  handoffId: "handoff:1",
  environmentId: "environment:other",
  label: "Other",
  threadId: "thread:moved",
});

// The letters upstream pairs up for its CJK index: this fork's without 々, 〆 and 〇.
const UPSTREAM_CJK_PAIRS =
  /(?=([\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]{2}))/g;
const upstreamCjkPairs = (text: string) =>
  Array.from(new Set(Array.from(text.matchAll(UPSTREAM_CJK_PAIRS), (found) => found[1]))).join(
    " ",
  ) || null;

/** Rows as upstream's own writers store them, added before this build opens the file. */
const seed = (db: NodeSqlite.DatabaseSync) => {
  const has = (table: string, column: string) =>
    db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !==
    undefined;
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const names = Object.keys(row);
    db.prepare(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).run(...Object.values(row));
  };
  insert("projection_projects", {
    project_id: "project:1",
    title: "Project",
    workspace_root: "/tmp/upstream-project",
    scripts_json: "[]",
    created_at: at,
    updated_at: at,
  });
  const thread = (id: string, overrides: Record<string, unknown> = {}) => {
    const payload = {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: "project:1",
      title: id,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides,
    };
    insert("orchestration_v2_projection_threads", {
      thread_id: id,
      project_id: "project:1",
      title: id,
      default_provider: "codex",
      provider_instance_id: providerInstanceId,
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: at,
      updated_at: at,
      archived_at: payload.archivedAt,
      payload_json: encodeJson(payload),
    });
  };
  const message = (thread: string, name: string, role: "user" | "assistant", text: string) =>
    insert("orchestration_v2_projection_messages", {
      message_id: `message:${thread}:${name}`,
      thread_id: thread,
      run_id: thread === threadId ? runId : null,
      role,
      streaming: 0,
      created_at: at,
      updated_at: at,
      ...(has("orchestration_v2_projection_messages", "cjk_bigrams")
        ? { cjk_bigrams: upstreamCjkPairs(text) }
        : {}),
      payload_json: encodeJson({
        createdBy: role === "user" ? "user" : "agent",
        creationSource: "web",
        id: `message:${thread}:${name}`,
        threadId: thread,
        runId: thread === threadId ? runId : null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      }),
    });

  thread(threadId);
  insert("orchestration_v2_projection_runs", {
    run_id: runId,
    thread_id: threadId,
    ordinal: 1,
    provider: "codex",
    provider_instance_id: providerInstanceId,
    status: "completed",
    requested_at: at,
    completed_at: at,
    payload_json: encodeJson({
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: `message:${threadId}:prompt`,
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    }),
  });
  message(threadId, "prompt", "user", "Where is the lighthouse?");
  message(threadId, "reply", "assistant", "人々は港の灯台に集まる");
  message(threadId, "deadline", "assistant", "〆切は明日");
  // Upstream's triggers skip a prompt that only stands for attachments, whatever whitespace leads it.
  message(threadId, "attachment", "user", `Ultrathink:\t${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`);
  const item = (name: string, ordinal: number, type: string, fields: object) =>
    insert("orchestration_v2_projection_turn_items", {
      turn_item_id: `item:${name}`,
      thread_id: threadId,
      run_id: runId,
      ordinal,
      type,
      status: "completed",
      updated_at: at,
      payload_json: encodeJson({
        id: `item:${name}`,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type,
        ...fields,
      }),
    });
  item("prompt", 1, "user_message", {
    createdBy: "user",
    creationSource: "web",
    messageId: `message:${threadId}:prompt`,
    inputIntent: "turn_start",
    text: "Where is the lighthouse?",
    attachments: [],
  });
  item("command", 2, "command_execution", { input: "ls", output: "harbor", exitCode: 0 });
  // Upstream's feedback card, a type this build does not know.
  item("feedback", 3, "feedback_request", {});
  item("reply", 4, "assistant_message", {
    messageId: `message:${threadId}:reply`,
    text: "人々は港の灯台に集まる",
    streaming: false,
  });

  thread("thread:archived", { archivedAt: at });
  message("thread:archived", "prompt", "user", "An archived lighthouse");
  thread("thread:delegated", {
    delegatedFrom: { environmentId: "environment:other", threadId: "thread:far", title: "Far" },
  });
  message("thread:delegated", "prompt", "user", "A delegated lighthouse");

  const task = (id: string, fields: Record<string, string> = {}) =>
    insert("scheduled_tasks", {
      task_id: id,
      title: id,
      prompt: "Check the harbor",
      enabled: 1,
      schedule_json: encodeJson({ type: "interval", everyMs: 3_600_000 }),
      project_id: "project:1",
      workspace_strategy_json: encodeJson({ type: "root" }),
      model_selection_json: encodeJson(modelSelection),
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: at,
      updated_at: at,
      next_run_at: at,
      last_run_status: "never",
      run_count: 3,
      ...fields,
    });
  task("task:plain");
  // Upstream 135's gate: the scheduled run starts only when this command exits 0.
  if (has("scheduled_tasks", "gate_script")) {
    task("task:gated", { gate_script: "test -f /tmp/harbor-open" });
  }
};

/** A database file upstream `version` made and used, closed again. */
const upstreamDatabase = Effect.fn("upstreamDatabase")(function* (
  version: string,
  alter: (db: NodeSqlite.DatabaseSync) => void = () => {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-database-" });
  const file = path.join(directory, "statev2.sqlite");
  const schema = yield* fs.readFileString(
    path.join(import.meta.dirname, "testkit", "upstreamDatabases", `${version}.sql`),
  );
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(schema);
    seed(db);
    alter(db);
    return { file, ledger: readLedger(db) };
  } finally {
    db.close();
  }
});

const readLedger = (db: NodeSqlite.DatabaseSync) =>
  db
    .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
    .all()
    .map((row) => [row.migration_id, row.name] as const);

const openedBy = (file: string) => {
  const layerDatabase = SqlitePersistence.layerFromPath(file).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "upstream-database" },
      ProviderAdapterRegistry.layerFromAdapters([
        {
          instanceId: providerInstanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.die("This test stops at the accepted turn"),
        } satisfies ProviderAdapter.ProviderAdapterV2["Service"],
      ]),
      { runEffectWorker: false, recoverOnStartup: true, databaseLayer: layerDatabase },
    ),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadSearch.layer,
  ).pipe(Layer.provideMerge(layerDatabase));
};

const columns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly column: string }>`
    SELECT tables.name || '.' || columns.name || ' ' || columns.type || ' ' || columns."notnull"
      || ' ' || columns.pk || ' ' || COALESCE(columns.dflt_value, 'none') AS "column"
    FROM sqlite_master AS tables, pragma_table_info(tables.name) AS columns
    WHERE tables.type = 'table'
  `;
  return rows.map((row) => row.column);
});

// The nightly stands for upstream's main branch when this was last checked, past the newest release.
const newest = "v0.1.18-nightly.20261222.6640";
const adopted = [
  "v0.1.8",
  "v0.1.9",
  "v0.1.10",
  "v0.1.11",
  "v0.1.12",
  "v0.1.13",
  "v0.1.14",
  "v0.1.15",
  "v0.1.16",
  "v0.1.17",
  newest,
];
const gated = new Set(["v0.1.16", "v0.1.17", newest]);

// Indexes an adopted database lacks or defines differently, by the upstream migration that did
// it. A query that names one of these with INDEXED BY fails in a database upstream wrote.
const INDEXES_UPSTREAM_CHANGED = [
  // DeferredSlashCommandIndex, whose condition upstream reworded after 0.1.13 shipped it.
  "orchestration_v2_projection_messages_deferred_command_idx",
  // 132_DropCommandReceiptSequenceIndex
  "idx_orch_command_receipts_sequence",
  // 136_DropUnusedNodeAndTurnItemIndexes
  "orchestration_v2_projection_nodes_parent_idx",
  "orchestration_v2_projection_nodes_provider_turn_idx",
  "orchestration_v2_projection_turn_items_provider_turn_idx",
  // 137_EffectClaimIndex
  "orchestration_v2_effect_outbox_claim_idx",
];

const indexes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND sql IS NOT NULL
      AND name NOT IN ${sql.in(INDEXES_UPSTREAM_CHANGED)}
    ORDER BY name
  `;
  // Upstream wrote some of these with IF NOT EXISTS and other line breaks; SQLite stores the text.
  return rows.map(
    (row) => `${row.name}: ${row.sql.replace("IF NOT EXISTS ", "").replace(/\s+/g, " ")}`,
  );
});

const searchTriggers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%' ORDER BY name
  `;
});

describe("databases upstream releases created", () => {
  it.effect.each(adopted)("%s opens, lists, reads, searches and continues", (version) =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(version);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { search } = yield* ThreadSearch.ThreadSearch;
        const found = (query: string) =>
          Effect.map(search({ query }), ({ matches }) =>
            matches.map((match) => match.threadId).toSorted(),
          );

        const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
        assert.deepEqual(
          ledger.map((row) => [row.migration_id, row.name]),
          migrationManifest.map(([id, name]) => [id, name]),
        );
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
        const expected = yield* runMigrations().pipe(
          Effect.andThen(Effect.all({ columns, searchTriggers, indexes })),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        assert.includeMembers(yield* columns, expected.columns);
        assert.includeMembers(yield* indexes, expected.indexes);
        // Upstream 168's triggers name this index, so every run and turn item write in a database
        // adopted from it fails once this fork drops or renames the index.
        assert.isTrue(
          expected.indexes.some((index) =>
            index.startsWith("orchestration_v2_projection_turn_items_message_ordinal_idx: "),
          ),
        );
        // Upstream 130 added thread triggers that empty the indexes of threads search lists here.
        assert.deepEqual(yield* searchTriggers, expected.searchTriggers);

        assert.deepEqual(
          yield* sql`SELECT task_id, enabled, run_count FROM scheduled_tasks ORDER BY task_id`,
          [
            ...(gated.has(version) ? [{ task_id: "task:gated", enabled: 1, run_count: 3 }] : []),
            { task_id: "task:plain", enabled: 1, run_count: 3 },
          ],
        );
        // Both are due. This build cannot check a gate script, so that task's schedule waits.
        const due = yield* listDueTasks(DateTime.makeUnsafe("2026-06-01T00:00:00.000Z"));
        assert.deepEqual(
          due.map((task) => task.id),
          ["task:plain"],
        );

        // SQLite uses a partial index only when its condition is the query's to the last character.
        const plan = yield* sql.unsafe<{ readonly detail: string }>(`
          EXPLAIN QUERY PLAN SELECT message_id FROM orchestration_v2_projection_messages
          WHERE thread_id = 'thread:main' AND ${DEFERRED_COMMAND_MESSAGE_CONDITION}
          ORDER BY created_at, message_id
        `);
        assert.include(
          plan.map((row) => row.detail).join(),
          "orchestration_v2_projection_messages_deferred_command_idx",
        );
        assert.deepEqual(
          yield* sql`SELECT rowid FROM orchestration_v2_message_search
            WHERE orchestration_v2_message_search MATCH '"without additional text"'`,
          [],
        );

        const { threads } = yield* store.getShellSnapshot();
        assert.includeMembers(
          threads.map((thread) => thread.id),
          [threadId, ThreadId.make("thread:delegated")],
        );
        assert.deepEqual(
          (yield* store.getThreadProjection(threadId)).turnItems.map((item) => item.id),
          ["item:prompt", "item:command", "item:reply"],
        );
        // Reads the active shell index by name.
        const older = yield* store.listOlderSettledThreads({
          before: { settledAt: "9999", threadId: ThreadId.make("thread:~") },
          limit: 5,
        });
        assert.deepEqual(older.threadIds, []);
        const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 50 });
        assert.lengthOf(window.projection.visibleTurnItems, 3);

        assert.deepEqual(yield* found("灯台"), [threadId]);
        // Upstream's pairs leave out 々 and 〆, so its CJK index finds neither word.
        assert.deepEqual(yield* found("人々"), [threadId]);
        assert.deepEqual(yield* found("〆切"), [threadId]);
        // Upstream 130 indexed neither a delegated nor an archived thread.
        assert.deepEqual(yield* found("lighthouse"), ["thread:delegated", threadId]);
        const archivedId = ThreadId.make("thread:archived");
        for (const [step, type] of (
          ["thread.unarchive", "thread.archive", "thread.unarchive"] as const
        ).entries()) {
          yield* orchestrator.dispatch({
            type,
            commandId: CommandId.make(`archive:${step}`),
            threadId: archivedId,
          });
          assert.deepEqual(yield* found("archived"), type === "thread.archive" ? [] : [archivedId]);
        }
        // Upstream 130's thread triggers would drop a thread as it moves to another environment.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json(${HANDOFF}))
          WHERE thread_id = ${archivedId}
        `;
        assert.deepEqual(yield* found("lighthouse"), [archivedId, "thread:delegated", threadId]);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId,
          messageId: MessageId.make("message:continue"),
          text: "Go on to the breakwater",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          continued.runs.map((run) => [run.ordinal, run.status]),
          [
            [1, "completed"],
            [2, "starting"],
          ],
        );
        const next = continued.runs[1]!;
        const context = yield* store.getTurnStartContext(threadId, next.id);
        assert.include(encodeJson(context), "Go on to the breakwater");
        assert.lengthOf(
          yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE effect_type = 'provider-turn.start'`,
          1,
        );
        assert.deepEqual(yield* found("breakwater"), [threadId]);
      }).pipe(Effect.provide(openedBy(file)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("deleting a workflow run takes the preview upstream 131 kept for it", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase("v0.1.15");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO workflow_runs
            (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at)
          VALUES ('run', 'demo', 1, 'demo:1', 'key', 'Demo', 'completed', ${at}, ${at})
        `;
        yield* sql`INSERT INTO workflow_run_result_previews VALUES ('run', '{}')`;
        yield* sql`DELETE FROM workflow_runs`;
        assert.deepEqual(yield* sql`SELECT run_id FROM workflow_run_result_previews`, []);
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the CLI releases upstream 177 recorded, also where adoption dropped its row",
    () =>
      Effect.gen(function* () {
        const { file } = yield* upstreamDatabase(newest, (db) => {
          db.exec("INSERT INTO provider_auto_update_releases VALUES ('codex', '1.2.3', 5, 1)");
        });
        const releases = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.isFalse(yield* hasPendingMigrations());
          return yield* sql`SELECT * FROM provider_auto_update_releases`;
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
        const kept = [{ installation: "codex", version: "1.2.3", install_at: 5, attempts: 1 }];
        assert.deepEqual(yield* releases, kept);

        // A build before migration 180 adopted the table and left its row out of the ledger.
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec("DELETE FROM effect_sql_migrations WHERE migration_id = 180");
        db.close();
        assert.deepEqual(yield* releases, kept);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a database with upstream 179's index opens, and stores and reads handoffs", () =>
    Effect.gen(function* () {
      // Copied from upstream, because no upstream tag has this migration yet.
      const { file } = yield* upstreamDatabase(newest, (db) => {
        db.exec(`
          CREATE INDEX orchestration_v2_projection_context_handoffs_window_idx
          ON orchestration_v2_projection_context_handoffs(
            thread_id,
            status,
            context_handoff_id,
            CASE WHEN json_valid(payload_json) THEN json_replace(
              json_remove(payload_json, '$.history', '$.delivery.omittedItemIds', '$.delivery.runId'),
              '$.summaryText', '', '$.delivery.itemIds', json('[]')
            ) END
          );
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (179, 'ContextHandoffWindowIndex');
        `);
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        assert.isFalse(yield* hasPendingMigrations());
        const summaryText = "The lighthouse is lit. ".repeat(1_000);
        const handoff = {
          id: "handoff:main",
          threadId,
          targetRunId: runId,
          fromProviderThreadIds: [],
          toProviderThreadId: "provider-thread:main",
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          status: "pending",
          summaryMessageId: null,
          summaryText,
          createdByProviderInstanceId: null,
          createdAt: at,
          updatedAt: at,
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_context_handoffs
            (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json)
          VALUES (${handoff.id}, ${threadId}, ${runId}, ${handoff.toProviderThreadId},
            ${handoff.strategy}, ${handoff.status}, ${at}, ${encodeJson(handoff)})
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_context_handoffs
          SET status = 'ready', payload_json = ${encodeJson({ ...handoff, status: "ready" })}
        `;
        const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 50 });
        const full = yield* store.getThreadProjection(threadId);
        for (const { contextHandoffs } of [window.projection, full]) {
          assert.deepEqual(
            contextHandoffs.map(({ id, status }) => [String(id), status]),
            [[handoff.id, "ready"]],
          );
        }
        assert.equal(full.contextHandoffs[0]!.summaryText, summaryText);
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      }).pipe(Effect.provide(openedBy(file)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a database with upstream 180 and 181 opens, and search reads its messages again", () =>
    Effect.gen(function* () {
      const touched = "2026-02-01T00:00:00.000Z";
      // Written from upstream's migrations, because no upstream tag has them yet.
      const { file } = yield* upstreamDatabase(newest, (db) => {
        for (const index of ["message_search", "message_cjk_search"]) {
          const table = `orchestration_v2_${index}`;
          db.exec(`
            DROP TRIGGER IF EXISTS ${table}_thread_exclude;
            CREATE TRIGGER ${table}_thread_exclude
            AFTER UPDATE OF deleted_at, archived_at, payload_json
            ON orchestration_v2_projection_threads
            WHEN old.archived_at IS NULL AND new.archived_at IS NOT NULL
            BEGIN
              DELETE FROM ${table} WHERE rowid IN (
                SELECT rowid FROM orchestration_v2_projection_messages
                WHERE thread_id = new.thread_id
              );
            END;
          `);
        }
        db.exec(`
          UPDATE orchestration_v2_projection_threads SET updated_at = '${touched}'
          WHERE thread_id = 'thread:main';
          INSERT INTO effect_sql_migrations (migration_id, name) VALUES
            (179, 'ContextHandoffWindowIndex'),
            (180, 'ScopedMessageSearchThreadTriggers'),
            (181, 'RefreshEscapeSearchText');
        `);
        db.prepare(
          `UPDATE orchestration_v2_projection_messages
           SET payload_json = json_set(payload_json, '$.text', ?) WHERE message_id = ?`,
        ).run(String.raw`The \*lit\* [港の〆切](<docs/a b.md>)`, `message:${threadId}:deadline`);
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { search } = yield* ThreadSearch.ThreadSearch;
        const found = (query: string) =>
          Effect.map(search({ query }), ({ matches }) => matches.map((match) => match.threadId));
        assert.isFalse(yield* hasPendingMigrations());
        assert.isAbove(yield* pendingMessageSearchRefresh(sql), 0);
        yield* MessageSearchRefresh.run();
        assert.equal(yield* pendingMessageSearchRefresh(sql), 0);
        const expected = yield* runMigrations().pipe(
          Effect.andThen(searchTriggers),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        assert.deepEqual(yield* searchTriggers, expected);
        for (const query of ["*lit*", "〆切", "港の〆切"]) {
          assert.deepEqual(yield* found(query), [threadId], query);
        }
        // Upstream no longer writes updatedAt into the payload, so the column has the newer time.
        assert.equal(DateTime.formatIso((yield* store.getThread(threadId)).updatedAt), touched);
      }).pipe(Effect.provide(openedBy(file)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a database with a migration this build has not checked is refused and left as it was",
    () =>
      Effect.gen(function* () {
        const later = [182, "LaterUpstreamMigration"] as const;
        const { file, ledger } = yield* upstreamDatabase(newest, (db) =>
          db
            .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
            .run(...later),
        );
        const exit = yield* Effect.exit(
          Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(file))),
        );
        assert.isTrue(Exit.isFailure(exit));
        const message = String(exit);
        assert.include(message, "records migrations this build does not know");
        assert.include(message, later.join("_"));
        const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
        try {
          assert.deepEqual(readLedger(db), ledger);
          assert.deepInclude(ledger, later);
          assert.equal(
            db
              .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'inference_requests'")
              .get()!.n,
            0,
          );
        } finally {
          db.close();
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
