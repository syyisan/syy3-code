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
import { projectTurnItemForWire } from "../orchestration-v2/WireProjection.ts";
import { listDueTasks } from "../scheduledTasks/ScheduledTaskService.ts";
import { adoptStepTurn } from "../workflows/WorkflowStore.ts";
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

const insertInto =
  (db: NodeSqlite.DatabaseSync) => (table: string, row: Record<string, string | number | null>) => {
    const names = Object.keys(row);
    db.prepare(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).run(...Object.values(row));
  };

/** Rows as upstream's own writers store them, added before this build opens the file. */
const seed = (db: NodeSqlite.DatabaseSync) => {
  const has = (table: string, column: string) =>
    db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !==
    undefined;
  const insert = insertInto(db);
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

const steppedId = ThreadId.make("thread:stepped");
const childId = ThreadId.make("thread:child");
// More steps than a snapshot shows inline, so each attempt folds.
const STEPS_PER_ATTEMPT = 160;

/** A steered run with many steps, a cancelled subagent, and a tool call from before a compaction. */
const seedSteps = (db: NodeSqlite.DatabaseSync) => {
  const insert = insertInto(db);
  for (const id of [steppedId, childId]) {
    db.prepare(`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
        interaction_mode, created_at, updated_at, payload_json
      )
      SELECT $id, project_id, $id, default_provider, provider_instance_id, runtime_mode,
        interaction_mode, created_at, updated_at,
        json_set(payload_json, '$.id', $id, '$.title', $id, '$.lineage', json($lineage))
      FROM orchestration_v2_projection_threads WHERE thread_id = '${threadId}'
    `).run({
      $id: id,
      $lineage: encodeJson({
        parentThreadId: id === childId ? steppedId : null,
        relationshipToParent: id === childId ? "subagent" : null,
        rootThreadId: steppedId,
      }),
    });
  }
  const steppedRun = "run:stepped";
  const root = (attempt: number) => `node:root:${attempt}`;
  insert("orchestration_v2_projection_runs", {
    run_id: steppedRun,
    thread_id: steppedId,
    ordinal: 1,
    provider: "codex",
    provider_instance_id: providerInstanceId,
    status: "completed",
    requested_at: at,
    completed_at: at,
    payload_json: encodeJson({
      id: steppedRun,
      threadId: steppedId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: "message:stepped",
      rootNodeId: root(2),
      activeAttemptId: "attempt:2",
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    }),
  });
  const node = (
    thread: string,
    id: string,
    fields: { run: string | null; root: string; kind: string; status: string },
  ) =>
    insert("orchestration_v2_projection_nodes", {
      node_id: id,
      thread_id: thread,
      run_id: fields.run,
      parent_node_id: id === fields.root ? null : fields.root,
      root_node_id: fields.root,
      kind: fields.kind,
      status: fields.status,
      started_at: at,
      completed_at: at,
      payload_json: encodeJson({
        id,
        threadId: thread,
        runId: fields.run,
        parentNodeId: id === fields.root ? null : fields.root,
        rootNodeId: fields.root,
        kind: fields.kind,
        status: fields.status,
        countsForRun: id === fields.root,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: at,
        completedAt: at,
      }),
    });
  const item = (
    thread: string,
    id: string,
    ordinal: number,
    fields: { run: string | null; node: string | null; type: string; status?: string },
    more: object,
  ) => {
    const status = fields.status ?? "completed";
    insert("orchestration_v2_projection_turn_items", {
      turn_item_id: id,
      thread_id: thread,
      run_id: fields.run,
      node_id: fields.node,
      ordinal,
      type: fields.type,
      status,
      updated_at: at,
      payload_json: encodeJson({
        id,
        threadId: thread,
        runId: fields.run,
        nodeId: fields.node,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: fields.type,
        ...more,
      }),
    });
  };
  item(
    steppedId,
    "item:stepped",
    1,
    { run: steppedRun, node: null, type: "user_message" },
    {
      createdBy: "user",
      creationSource: "web",
      messageId: "message:stepped",
      inputIntent: "turn_start",
      text: "Survey the harbor",
      attachments: [],
    },
  );
  let ordinal = 1;
  for (const attempt of [1, 2]) {
    const status = attempt === 1 ? "superseded" : "completed";
    insert("orchestration_v2_projection_run_attempts", {
      attempt_id: `attempt:${attempt}`,
      thread_id: steppedId,
      run_id: steppedRun,
      attempt_ordinal: attempt,
      root_node_id: root(attempt),
      provider: "codex",
      provider_thread_id: "provider-thread:stepped",
      status,
      provider_instance_id: providerInstanceId,
      payload_json: encodeJson({
        id: `attempt:${attempt}`,
        runId: steppedRun,
        attemptOrdinal: attempt,
        rootNodeId: root(attempt),
        providerInstanceId,
        providerThreadId: "provider-thread:stepped",
        providerTurnId: null,
        reason: attempt === 1 ? "initial" : "steering_restart",
        status,
        startedAt: at,
        completedAt: at,
      }),
    });
    node(steppedId, root(attempt), {
      run: steppedRun,
      root: root(attempt),
      kind: "root_turn",
      status: "completed",
    });
    for (let step = 1; step <= STEPS_PER_ATTEMPT; step++) {
      const id = `step:${attempt}:${String(step).padStart(3, "0")}`;
      node(steppedId, `node:${id}`, {
        run: steppedRun,
        root: root(attempt),
        kind: "tool_call",
        status: "completed",
      });
      ordinal += 1;
      item(
        steppedId,
        `item:${id}`,
        ordinal,
        { run: steppedRun, node: `node:${id}`, type: "command_execution" },
        { input: `sound ${step}`, output: `depth ${step}`, exitCode: 0 },
      );
    }
  }
  item(
    steppedId,
    "item:stepped:tool",
    ordinal + 1,
    { run: steppedRun, node: null, type: "dynamic_tool" },
    { toolName: "chart", input: { area: "harbor" }, output: "x".repeat(8_000) },
  );
  item(
    steppedId,
    "item:stepped:reply",
    ordinal + 2,
    { run: steppedRun, node: null, type: "assistant_message" },
    { messageId: "message:stepped:reply", text: "The harbor is deep.", streaming: false },
  );
  // A provider's own subagent: its turn and its steps have no run.
  node(childId, "node:child:root", {
    run: null,
    root: "node:child:root",
    kind: "root_turn",
    status: "cancelled",
  });
  node(childId, "node:child:step", {
    run: null,
    root: "node:child:root",
    kind: "tool_call",
    status: "cancelled",
  });
  item(
    childId,
    "item:child:step",
    1,
    { run: null, node: "node:child:step", type: "command_execution", status: "cancelled" },
    { input: "sound" },
  );
};

/** What upstream's `deleteStepNodes` leaves: only the last attempt can be told from the run. */
const dropStepNodes = (db: NodeSqlite.DatabaseSync) => {
  const dropped = db
    .prepare(`
    DELETE FROM orchestration_v2_projection_nodes
    WHERE kind = 'tool_call' AND root_node_id IN ('node:root:2', 'node:child:root')
  `)
    .run();
  assert.equal(dropped.changes, STEPS_PER_ATTEMPT + 1);
};

/** What upstream's `deleteIdleSteps` and `expireCompactedOutput` leave. */
const dropOldSteps = (db: NodeSqlite.DatabaseSync) => {
  db.exec(`
    DELETE FROM orchestration_v2_projection_turn_items WHERE type = 'command_execution';
    DELETE FROM orchestration_v2_turn_item_positions WHERE turn_item_id NOT IN (
      SELECT turn_item_id FROM orchestration_v2_projection_turn_items
    );
    DELETE FROM orchestration_v2_projection_nodes WHERE kind = 'tool_call';
    UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(json_remove(payload_json, '$.output'), '$.outputExpired', json('true'))
    WHERE turn_item_id = 'item:stepped:tool';
    INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES ('expired-output:${steppedId}', 1, 400, '${at}');
  `);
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
const newest = "v0.1.18-nightly.20261224.6733";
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
    (row) => `${row.name}: ${row.sql.replace("IF NOT EXISTS ", "").replace(/\s+/g, " ").trim()}`,
  );
});

const searchTriggers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_%' ORDER BY name
  `;
});

// What upstream's migrations past the newest dump do, in upstream's own words.
const UPSTREAM_TAIL: ReadonlyArray<readonly [id: number, name: string, sql: string]> = [
  [
    183,
    "DeletedThreadCleanupClaims",
    `ALTER TABLE orchestration_v2_effect_outbox
       ADD COLUMN deleted_thread_cleanup INTEGER NOT NULL DEFAULT 0;
     CREATE INDEX orchestration_v2_effect_outbox_claim_live_idx
     ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
     WHERE status = 'pending' AND deleted_thread_cleanup = 0;`,
  ],
  [
    184,
    "LatestAuthoredMessageIndex",
    `CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_authored_idx
     ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
     WHERE role = 'user'
       AND json_valid(payload_json)
       AND json_extract(payload_json, '$.createdBy') = 'user'
       AND json_extract(payload_json, '$.scheduledTaskId') IS NULL;`,
  ],
  [
    185,
    "FewerEventIndexWrites",
    `DROP INDEX IF EXISTS idx_orch_events_stream_sequence;
     DROP INDEX IF EXISTS idx_orch_events_command_id;
     CREATE INDEX idx_orch_events_command_id
     ON orchestration_events(command_id)
     WHERE command_id IS NOT NULL;`,
  ],
  [
    186,
    "ResumingMessageIndex",
    `CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_resuming_idx
     ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
     WHERE role = 'user' AND CASE WHEN json_valid(payload_json) THEN
     json_extract(payload_json, '$.createdBy') = 'user'
     OR (json_extract(payload_json, '$.createdBy') = 'agent'
       AND json_extract(payload_json, '$.creationSource') = 'mcp')
   END;`,
  ],
  [
    187,
    "RunningNativeSubagentIndex",
    `CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_running_native_idx
     ON orchestration_v2_projection_subagents(thread_id)
     WHERE origin = 'provider_native' AND status = 'running';`,
  ],
  // Rewrote stored search_text, which this fork's own refresh checks again after adoption.
  [188, "RefreshMultilineInlineCodeSearchText", ""],
  [
    189,
    "SharedSessionSubagentIndexes",
    `DROP INDEX IF EXISTS orchestration_v2_projection_provider_threads_session_idx;
     CREATE INDEX orchestration_v2_projection_provider_threads_session_idx
     ON orchestration_v2_projection_provider_threads(provider_session_id, provider_thread_id);
     DROP INDEX IF EXISTS orchestration_v2_projection_subagents_provider_thread_idx;
     CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx
     ON orchestration_v2_projection_subagents(provider_thread_id, thread_id);`,
  ],
  [
    190,
    "LaunchNotices",
    `CREATE TABLE launch_notices (
       notice_key TEXT PRIMARY KEY, caller_thread_id TEXT NOT NULL, environment_id TEXT,
       thread_id TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, link TEXT,
       expires_at TEXT NOT NULL
     );`,
  ],
  [
    191,
    "SubagentThreadIndex",
    `CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_id_thread_idx
     ON orchestration_v2_projection_subagents(subagent_id, thread_id);`,
  ],
  [
    192,
    "RunInstanceExecutionOrder",
    `DROP INDEX IF EXISTS orchestration_v2_projection_runs_thread_instance_idx;
     CREATE INDEX orchestration_v2_projection_runs_thread_instance_idx
     ON orchestration_v2_projection_runs(
       thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
     );`,
  ],
  [
    193,
    "FewerTurnItemIndexes",
    `DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_thread_ordinal_idx;
     DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_run_ordinal_idx;
     DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_thread_run_idx;
     DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_active_run_idx;
     DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_recovery_idx;
     DROP TRIGGER IF EXISTS orchestration_v2_thread_item_counts_run_insert;
     DROP TRIGGER IF EXISTS orchestration_v2_thread_item_counts_run_delete;
     CREATE TRIGGER orchestration_v2_thread_item_counts_run_insert
     AFTER INSERT ON orchestration_v2_projection_runs
     BEGIN
     INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
     SELECT thread_id, COUNT(*)
     FROM orchestration_v2_projection_turn_items
     WHERE inline_work_output >= 0 AND run_id = new.run_id
     GROUP BY thread_id
     ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
     END;
     CREATE TRIGGER orchestration_v2_thread_item_counts_run_delete
     AFTER DELETE ON orchestration_v2_projection_runs
     BEGIN
     UPDATE orchestration_v2_projection_thread_item_counts
     SET item_count = item_count - (
     SELECT COUNT(*)
     FROM orchestration_v2_projection_turn_items item
     WHERE item.inline_work_output >= 0 AND item.run_id = old.run_id
     AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
     )
     WHERE thread_id IN (
     SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE inline_work_output >= 0 AND run_id = old.run_id
     );
     DELETE FROM orchestration_v2_projection_thread_item_counts
     WHERE item_count <= 0 AND thread_id IN (
     SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE inline_work_output >= 0 AND run_id = old.run_id
     );
     END;`,
  ],
  [
    194,
    "ProgressWrites",
    `ALTER TABLE orchestration_v2_projection_threads ADD COLUMN last_sequence INTEGER NOT NULL DEFAULT 0;
     UPDATE orchestration_v2_projection_threads SET last_sequence = COALESCE((
       SELECT MAX(sequence) FROM orchestration_events
       INDEXED BY idx_orchestration_events_agent_stream_sequence
       WHERE application_event_version = 2 AND aggregate_kind = 'thread'
         AND stream_id = orchestration_v2_projection_threads.thread_id
     ), 0);
     DROP TABLE orchestration_v2_turn_item_positions;`,
  ],
];

const applyUpstreamTail = (db: NodeSqlite.DatabaseSync, through: number) => {
  const record = db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)");
  for (const [id, name, statements] of UPSTREAM_TAIL) {
    if (id > through) break;
    db.exec(statements);
    record.run(id, name);
  }
};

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
        // Upstream 130 added thread triggers of its own.
        assert.deepEqual(yield* searchTriggers, expected.searchTriggers);

        assert.deepEqual(
          yield* sql`SELECT task_id, enabled, run_count FROM scheduled_tasks ORDER BY task_id`,
          [
            ...(gated.has(version) ? [{ task_id: "task:gated", enabled: 1, run_count: 3 }] : []),
            { task_id: "task:plain", enabled: 1, run_count: 3 },
          ],
        );
        // Upstream's gate script comes along, and the run checks it.
        const due = yield* listDueTasks(DateTime.makeUnsafe("2026-06-01T00:00:00.000Z"));
        assert.deepEqual(
          due.map((task) => [task.id, task.gateScript]),
          [
            ...(gated.has(version) ? [["task:gated", "test -f /tmp/harbor-open"]] : []),
            ["task:plain", undefined],
          ],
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
        // Search lists neither a delegated nor an archived thread.
        assert.deepEqual(yield* found("lighthouse"), [threadId]);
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
        // A thread that moves to another environment is found there.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json(${HANDOFF}))
          WHERE thread_id = ${archivedId}
        `;
        assert.deepEqual(yield* found("lighthouse"), [threadId]);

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

  it.effect("threads read the same after upstream dropped the nodes of finished steps", () =>
    Effect.gen(function* () {
      const readThreads = (drop: boolean) =>
        Effect.gen(function* () {
          const { file } = yield* upstreamDatabase(newest, (db) => {
            seedSteps(db);
            if (drop) dropStepNodes(db);
          });
          return yield* Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const sorted = <P extends { readonly nodes: ReadonlyArray<{ readonly id: string }> }>(
              projection: P,
            ) => ({
              ...projection,
              nodes: projection.nodes.toSorted((left, right) => left.id.localeCompare(right.id)),
            });
            const whole = sorted(yield* store.getThreadProjection(steppedId));
            const folded = sorted(
              (yield* store.getThreadSnapshotWindow(steppedId, {
                rowLimit: 500,
                userTurnLimit: 10,
                deferWork: true,
              })).projection,
            );
            const folds = folded.visibleTurnItems.flatMap(({ sourceItemId, item }) =>
              item.deferredWork === undefined ? [] : [{ sourceItemId, ...item.deferredWork }],
            );
            const pages = yield* Effect.forEach(folds, (fold) =>
              store.getThreadHistoryPage(steppedId, fold.cursor, fold.sourceItemId, false, "work"),
            );
            const child = (yield* store.getThreadSnapshotWindow(childId, { rowLimit: 50 }))
              .projection.nodes;
            return {
              whole,
              folded,
              folds,
              pages,
              childRoot: child.find((n) => n.kind === "root_turn"),
            };
          }).pipe(Effect.provide(openedBy(file)));
        });
      const intact = yield* readThreads(false);
      assert.deepEqual(
        intact.folds.map((fold) => fold.itemCount),
        [STEPS_PER_ATTEMPT, STEPS_PER_ATTEMPT],
      );
      assert.equal(intact.childRoot?.status, "cancelled");
      assert.deepEqual(yield* readThreads(true), intact);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("threads open, search and continue after upstream deleted their old steps", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(newest, (db) => {
        seedSteps(db);
        dropOldSteps(db);
      });
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { search } = yield* ThreadSearch.ThreadSearch;
        const window = { rowLimit: 500, userTurnLimit: 10, deferWork: true };
        const shown = (id: ThreadId) =>
          Effect.map(store.getThreadSnapshotWindow(id, window), ({ projection }) =>
            projection.visibleTurnItems.map(({ item }) => item),
          );
        const stepped = yield* shown(steppedId);
        assert.deepEqual(
          stepped.map((item) => String(item.id)),
          ["item:stepped", "item:stepped:tool", "item:stepped:reply"],
        );
        assert.deepInclude(projectTurnItemForWire(stepped[1]!), {
          input: { area: "harbor" },
          outputOmitted: true,
          outputExpired: true,
        });
        assert.deepEqual(yield* shown(childId), []);

        assert.deepEqual(
          (yield* shown(threadId)).map((item) => String(item.id)),
          ["item:prompt", "item:reply"],
        );
        assert.deepEqual(
          (yield* search({ query: "灯台" })).matches.map((match) => match.threadId),
          [threadId],
        );
        for (const id of [threadId, steppedId]) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`continue:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:continue:${id}`),
            text: "Go on to the breakwater",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const { runs } = yield* orchestrator.getThreadProjection(id);
          assert.deepEqual(
            runs.map((run) => run.status),
            ["completed", "starting"],
          );
          const context = yield* store.getTurnStartContext(id, runs[1]!.id);
          assert.include(encodeJson(context), "Go on to the breakwater");
        }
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

  it.effect("a workflow step's message survives adopting upstream 182 and the next start", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(newest, (db) => {
        db.exec(`
          INSERT INTO workflow_runs
            (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at)
          VALUES ('run', 'demo', 1, 'demo:1', 'key', 'Demo', 'running', '${at}', '${at}');
          INSERT INTO workflow_steps (run_id, name, kind, status, attempts, started_at, message_id)
          VALUES ('run', 'write', 'agent', 'running', 1, '${at}', 'message:step');
        `);
      });
      const start = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepInclude(
          ledger.map((row) => [row.migration_id, row.name]),
          [191, "WorkflowStepMessage"],
        );
        assert.deepEqual(yield* sql`SELECT message_id FROM workflow_steps`, [
          { message_id: "message:step" },
        ]);
        return ledger;
      });
      const first = yield* Effect.provide(start, openedBy(file));
      assert.deepEqual(yield* Effect.provide(start, openedBy(file)), first);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const turn = { messageId: "message:step", threadId: "thread:step", turnId: "run:step" };
        assert.isTrue(yield* adoptStepTurn(turn));
        assert.deepEqual(yield* sql`SELECT thread_id, turn_id FROM workflow_steps`, [
          { thread_id: turn.threadId, turn_id: turn.turnId },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a deletion's cleanup marks survive adopting upstream 183 and the next start", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(newest, (db) => {
        // The newest dump ends at 182, so this adds what upstream's 183 does.
        db.exec(`
          ALTER TABLE orchestration_v2_effect_outbox
            ADD COLUMN deleted_thread_cleanup INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX orchestration_v2_effect_outbox_claim_live_idx
            ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
            WHERE status = 'pending' AND deleted_thread_cleanup = 0;
          INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (183, 'DeletedThreadCleanupClaims');
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            available_at, created_at, updated_at, deleted_thread_cleanup
          ) VALUES ('effect:purge', 'command:delete', 'thread:gone', 'thread-content.purge',
            '{"type":"thread-content.purge"}', 'pending', '${at}', '${at}', '${at}', 1);
        `);
      });
      const start = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepEqual(
          yield* sql`
            SELECT deleted_thread_cleanup FROM orchestration_v2_effect_outbox
            WHERE effect_id = 'effect:purge'
          `,
          [{ deleted_thread_cleanup: 1 }],
        );
        return yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
      const first = yield* start;
      assert.deepEqual(
        first.map((row) => [row.migration_id, row.name]),
        migrationManifest.map(([id, name]) => [id, name]),
      );
      assert.deepEqual(yield* start, first);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194])(
    "a database upstream migrated through %i runs each migration once, and the next start none",
    (through) =>
      Effect.gen(function* () {
        const { file } = yield* upstreamDatabase(newest, (db) => applyUpstreamTail(db, through));
        const start = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.isFalse(yield* hasPendingMigrations());
          assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
          assert.isAbove(yield* pendingMessageSearchRefresh(sql), 0);
          return {
            ledger: yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
            indexes: yield* indexes,
          };
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
        const first = yield* start;
        assert.deepEqual(
          first.ledger.map((row) => [row.migration_id, row.name]),
          migrationManifest.map(([id, name]) => [id, name]),
        );
        const fresh = yield* runMigrations().pipe(
          Effect.andThen(indexes),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        assert.includeMembers(first.indexes, fresh);
        assert.notInclude(first.indexes.join("\n"), "idx_orch_events_stream_sequence");
        assert.deepEqual(yield* start, first);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the launch notices upstream 190 stored, also where adoption dropped its row",
    () =>
      Effect.gen(function* () {
        const { file } = yield* upstreamDatabase(newest, (db) => {
          applyUpstreamTail(db, 190);
          db.exec(`
            INSERT INTO launch_notices VALUES
              ('here:t:r', 'caller', NULL, 't', 'p', 'r', NULL, '2027-01-01T00:00:00.000Z'),
              ('box:t:r', 'caller', 'box', 't', 'p', 'r', 'link', '2027-01-01T00:00:00.000Z')
          `);
        });
        const notices = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.isFalse(yield* hasPendingMigrations());
          const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
          assert.deepEqual(
            ledger.map((row) => [row.migration_id, row.name]),
            migrationManifest.map(([id, name]) => [id, name]),
          );
          return yield* sql`SELECT notice_key, environment_id, link FROM launch_notices ORDER BY 1`;
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
        const kept = [
          { notice_key: "box:t:r", environment_id: "box", link: "link" },
          { notice_key: "here:t:r", environment_id: null, link: null },
        ];
        assert.deepEqual(yield* notices, kept);
        assert.deepEqual(yield* notices, kept);

        // An earlier build dropped upstream 190 as unused and left its table behind.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 206`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })));
        assert.deepEqual(yield* notices, kept);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a populated database at 203 takes 204 and up, and a second run changes nothing", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(newest);
      const open = SqlitePersistence.layerFromPath(file);
      const state = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
        const runs = yield* sql`SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id`;
        assert.isNotEmpty(runs);
        return {
          runs,
          threads: yield* sql`
            SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id
          `,
          subagents: yield* sql`
            SELECT * FROM orchestration_v2_projection_subagents ORDER BY subagent_id
          `,
          ledger: yield* sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY 1`,
          items: yield* sql`
            SELECT * FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id
          `,
          itemCounts: yield* sql`
            SELECT * FROM orchestration_v2_projection_thread_item_counts ORDER BY thread_id
          `,
          indexes: yield* indexes,
        };
      }).pipe(Effect.provide(open));
      const rewind = (dropIndexes: boolean) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 204`;
          if (!dropIndexes) return;
          yield* sql`DROP INDEX orchestration_v2_projection_subagents_id_thread_idx`;
          yield* sql`DROP INDEX orchestration_v2_projection_runs_thread_instance_idx`;
          yield* sql`DROP TABLE launch_notices`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })));
      const migrated = yield* state;
      yield* rewind(true);
      assert.deepEqual(yield* state, migrated);
      yield* rewind(false);
      assert.deepEqual(yield* state, migrated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the pruned workflow runs upstream 122 recorded, also where adoption dropped its row",
    () =>
      Effect.gen(function* () {
        const { file } = yield* upstreamDatabase(newest, (db) => {
          db.exec("INSERT INTO workflow_opened_run_receipts VALUES ('triage', 'trigger:1')");
        });
        const receipts = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.isFalse(yield* hasPendingMigrations());
          const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
          assert.deepEqual(
            ledger.map((row) => [row.migration_id, row.name]),
            migrationManifest.map(([id, name]) => [id, name]),
          );
          return yield* sql`SELECT * FROM workflow_opened_run_receipts`;
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
        const kept = [{ workflow: "triage", idempotency_key: "trigger:1" }];
        assert.deepEqual(yield* receipts, kept);
        assert.deepEqual(yield* receipts, kept);

        // An earlier build dropped upstream 122 as unused and left its table behind.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 196`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })));
        assert.deepEqual(yield* receipts, kept);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "takes upstream 120 as recorded, and runs it again where adoption dropped its row",
    () =>
      Effect.gen(function* () {
        const { file } = yield* upstreamDatabase(newest, (db) => {
          db.exec(`
            INSERT INTO peer_environment_links (
              environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_error
            ) VALUES (
              'box', 'secret-box', 'Box', '[]', 'auto',
              '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'Box did not answer.'
            )
          `);
        });
        const lastErrors = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.isFalse(yield* hasPendingMigrations());
          assert.deepEqual(
            yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id = 197`,
            [{ name: "PeerLinkReachabilityErrors" }],
          );
          return yield* sql`SELECT last_error FROM peer_environment_links`;
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
        assert.deepEqual(yield* lastErrors, [{ last_error: "Box did not answer." }]);

        // An earlier build dropped upstream 120 as unused.
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec("DELETE FROM effect_sql_migrations WHERE migration_id >= 197");
        db.close();
        assert.deepEqual(yield* lastErrors, [{ last_error: null }]);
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
        db.exec("DELETE FROM effect_sql_migrations WHERE migration_id >= 180");
        db.close();
        assert.deepEqual(yield* releases, kept);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a database with upstream 179's index opens, and stores and reads handoffs", () =>
    Effect.gen(function* () {
      const { file } = yield* upstreamDatabase(newest);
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
      const { file } = yield* upstreamDatabase(newest, (db) => {
        db.exec(`
          UPDATE orchestration_v2_projection_threads SET updated_at = '${touched}'
          WHERE thread_id = 'thread:main';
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
        const later = [183, "LaterUpstreamMigration"] as const;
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
