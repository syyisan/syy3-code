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
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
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

/** Rows as upstream's own writers store them, added before this build opens the file. */
const seed = (db: NodeSqlite.DatabaseSync) => {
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

  insert("scheduled_tasks", {
    task_id: "task:1",
    title: "Nightly",
    prompt: "Check the harbor",
    enabled: 1,
    schedule_json: encodeJson({ type: "interval", everyMinutes: 60 }),
    project_id: "project:1",
    workspace_strategy_json: encodeJson({ type: "root" }),
    model_selection_json: encodeJson(modelSelection),
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: at,
    updated_at: at,
    last_run_status: "never",
    run_count: 3,
  });
};

/** A database file upstream `version` made and used, closed again. */
const upstreamDatabase = Effect.fn("upstreamDatabase")(function* (version: string) {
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

const adopted = [
  "v0.1.8",
  "v0.1.9",
  "v0.1.10",
  "v0.1.11",
  "v0.1.12",
  "v0.1.13",
  "v0.1.14",
  "v0.1.15",
];
// Upstream 130 leaves delegated threads out of the index, which this fork's search lists.
const indexedByUpstream130 = new Set(["v0.1.14", "v0.1.15"]);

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
        const expectedColumns = yield* runMigrations().pipe(
          Effect.andThen(columns),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        assert.includeMembers(yield* columns, expectedColumns);

        assert.deepEqual(yield* sql`SELECT enabled, run_count FROM scheduled_tasks`, [
          { enabled: 1, run_count: 3 },
        ]);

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
        const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 50 });
        assert.lengthOf(window.projection.visibleTurnItems, 3);

        assert.deepEqual(yield* found("灯台"), [threadId]);
        assert.deepEqual(yield* found("人々"), [threadId]);
        const everyLighthouse = ["thread:archived", "thread:delegated", "thread:main"];
        assert.deepEqual(
          yield* found("lighthouse"),
          indexedByUpstream130.has(version) ? [threadId] : everyLighthouse.slice(1),
        );
        // The triggers upstream 130 left behind follow a thread out of the archive and back.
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
        // They also drop a thread that moves to another environment, which this fork's search lists.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json(${HANDOFF}))
          WHERE thread_id = ${archivedId}
        `;
        assert.deepEqual(
          yield* found("archived"),
          indexedByUpstream130.has(version) ? [] : [archivedId],
        );
        yield* rebuildMessageSearch(sql);
        assert.deepEqual(yield* found("lighthouse"), everyLighthouse);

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

  it.effect.each([
    { version: "v0.1.16", unknown: ["134_RefreshLinkLabelSearchText"] },
    {
      version: "v0.1.17",
      unknown: ["134_RefreshLinkLabelSearchText", "164_ProviderThreadNativeIdIndex"],
    },
  ])("$version is refused and left as it was", ({ version, unknown }) =>
    Effect.gen(function* () {
      const { file, ledger } = yield* upstreamDatabase(version);
      const exit = yield* Effect.exit(
        Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(file))),
      );
      assert.isTrue(Exit.isFailure(exit));
      const message = String(exit);
      assert.include(message, "records migrations this build does not know");
      for (const name of unknown) assert.include(message, name);
      const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        assert.deepEqual(readLedger(db), ledger);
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
