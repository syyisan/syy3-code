import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  type ServerSettingsError,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as CheckpointRefs from "../checkpointing/CheckpointRefs.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CheckpointRefsTestkit from "../orchestration-v2/testkit/CheckpointRefsTestkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
} from "../orchestration-v2/testkit/fixtures/shared.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  NodeServices.layer,
);

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      contextTokens: null as number | null,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const PI_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("pi"), model: "default" };

// Pi threads are owned by their session file path, not the session UUID.
const nativeId = ({ source }: ReturnType<typeof candidate>) =>
  source.provider === "pi" ? source.filePath : source.providerSessionId;

function importId(source: ReturnType<typeof candidate>) {
  return ThreadId.make(
    `import:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  );
}

const seedOwner = Effect.fn(function* (
  source: ReturnType<typeof candidate>,
  lifecycle: "active" | "archived" | "deleted" = "active",
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, providerSessionId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const threadId = ThreadId.make(`owner:${providerInstanceId}:${providerSessionId}`);
  const driver = ProviderDriverKind.make(provider);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Native thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: source.thread.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: lifecycle === "archived" ? now : null,
    deletedAt: lifecycle === "deleted" ? now : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return threadId;
});

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
  realScan?: {
    readonly workspaceRoot: string;
    readonly scanner: AgentSessionScanner.AgentSessionScanner["Service"];
  },
  workspace?: {
    readonly root: string;
    readonly checkpoints: CheckpointService.CheckpointServiceV2["Service"];
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const workspaceRoot = workspace?.root ?? realScan?.workspaceRoot ?? "/workspace/project";
  yield* sql`INSERT OR IGNORE INTO projection_projects ${sql.insert({
    project_id: projectId,
    title: "Project",
    workspace_root: workspaceRoot,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
  })}`;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const withTransaction: typeof sql.withTransaction = (effect) =>
    beforeTransaction.pipe(Effect.andThen(sql.withTransaction(effect)));
  const importSql = new Proxy(sql, {
    get: (target, key, receiver) =>
      key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
  });
  const sinkLayer = Layer.fresh(EventSink.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, importSql),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, {
          ...events,
          publishCommitted: (batch) =>
            events.publishCommitted(batch).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  published.push(...batch);
                }),
              ),
            ),
        }),
      ),
    ),
  );
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          sinkLayer,
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          realScan === undefined
            ? Layer.mock(AgentSessionScanner.AgentSessionScanner)({
                recentThreads: () => Stream.fromIterable(candidates),
              })
            : Layer.succeed(AgentSessionScanner.AgentSessionScanner, realScan.scanner),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              projectStore.get(projectId).pipe(
                Effect.map(
                  Option.map(() => ({
                    id: projectId,
                    title: "Project",
                    workspaceRoot,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: timestamp,
                    updatedAt: timestamp,
                    deletedAt: null,
                  })),
                ),
                Effect.orDie,
              ),
          }),
          Layer.succeed(ProjectStore.ProjectStoreV2, projectStore),
          workspace === undefined
            ? Layer.mock(CheckpointService.CheckpointServiceV2)({
                clearThreadSnapshots: () => Effect.succeed(true),
              })
            : Layer.succeed(CheckpointService.CheckpointServiceV2, workspace.checkpoints),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId, fields) =>
              projections
                .getThreadRecords(threadId, fields)
                .pipe(
                  Effect.mapError(
                    (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
                  ),
                ),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)(
            getAdapter === undefined ? {} : { get: getAdapter },
          ),
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            threadCommands ?? (yield* ThreadCommandExecutor.make),
          ),
        ),
      ),
    ),
  );
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  return {
    run: importer.importRecentAgentThreads({ projectId }),
    importNativeHistory: importer.importNativeHistory,
    listDeleted: importer.listDeletedThreads(projectId),
    restore: (threadId: ThreadId) => importer.restoreDeletedThread({ projectId, threadId }),
    published,
  };
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const active = candidate(CODEX_MODEL_SELECTION, "active");
      const archived = candidate(
        CLAUDE_MODEL_SELECTION,
        "020e7f00-dce6-406b-8ec6-ed90498945d6",
        "claudeAgent",
      );
      const deleted = candidate(CODEX_MODEL_SELECTION, "deleted");
      const ownedPi = candidate(PI_MODEL_SELECTION, "owned-pi", "pi");
      const owners = [
        yield* seedOwner(active),
        yield* seedOwner(archived, "archived"),
        yield* seedOwner(deleted, "deleted"),
        yield* seedOwner(ownedPi),
      ];
      const before = yield* Effect.forEach(owners, (id) =>
        projections.getThreadRecords(id, ["providerThreads"]),
      );
      const otherInstance = candidate(
        { ...CLAUDE_MODEL_SELECTION, instanceId: ProviderInstanceId.make("claude-other") },
        archived.source.providerSessionId,
        "claudeAgent",
      );
      const unowned = candidate(CODEX_MODEL_SELECTION, "unowned");
      unowned.thread.omittedMessageCount = 1;
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat ", branch: "feat" };
      const unownedPi = candidate(PI_MODEL_SELECTION, "unowned-pi", "pi");
      const importer = yield* makeImporter([
        active,
        archived,
        deleted,
        ownedPi,
        otherInstance,
        unowned,
        unownedPi,
      ]);

      expect(yield* importer.run).toEqual({ importedCount: 3, skippedCount: 0 });
      for (const source of [active, archived, deleted, ownedPi]) {
        const threadId = importId(source);
        expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
        expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
        expect(yield* runtimes.getByThreadId({ threadId })).toEqual(Option.none());
      }
      expect(
        yield* Effect.forEach(owners, (id) =>
          projections.getThreadRecords(id, ["providerThreads"]),
        ),
      ).toEqual(before);
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(otherInstance), importId(unowned), importId(unownedPi)]));
      for (const source of [otherInstance, unowned, unownedPi]) {
        const threadId = importId(source);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
          "providerThreads",
        ]);
        expect(records.messages.map((message) => message.text)).toEqual(["Fix it", "Fixed"]);
        const notices = records.turnItems.filter((item) => item.type === "system_notice");
        if (source === unowned) {
          expect(records.turnItems[0]).toBe(notices[0]);
          expect(notices).toMatchObject([
            {
              ordinal: 1,
              runId: null,
              message: expect.stringContaining("1 earlier message was not imported"),
            },
          ]);
        } else {
          expect(notices).toEqual([]);
        }
        expect(records.thread.historyOrigin).toBe("v1_import");
        expect(records.thread.worktreePath).toBe(source.worktree?.path ?? null);
        expect(records.thread.branch).toBe(source.worktree?.branch ?? null);
        expect(records.thread.activeProviderThreadId).toBe(records.providerThreads[0]?.id);
        expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(nativeId(source));
        expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
          providerInstanceId: source.source.providerInstanceId,
          resumeCursor:
            source.source.provider === "claudeAgent"
              ? { threadId, resume: source.source.providerSessionId }
              : { threadId: nativeId(source) },
          runtimePayload: {
            cwd: source.worktree?.path ?? "/workspace/project",
            importedTranscripts: [source.source],
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("tolerates a missing transcript owner but propagates failed ownership reads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const source = candidate(CODEX_MODEL_SELECTION, "ownership-read");
    const threadId = importId(source);
    yield* runtimes.upsert({
      threadId: ThreadId.make("missing-owner"),
      providerName: "codex",
      providerInstanceId: source.source.providerInstanceId,
      adapterKey: "codex",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: timestamp,
      resumeCursor: null,
      runtimePayload: { importedTranscripts: [source.source] },
    });
    yield* runtimes.recordImportedTranscript({
      threadId: ThreadId.make("missing-owner"),
      source: source.source,
    });
    const importer = yield* makeImporter([source]);
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });

    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    expect(yield* Effect.flip(importer.run)).toMatchObject({
      _tag: "AgentSessionScanError",
      operation: "read-projects",
      cause: {
        _tag: "OrchestratorProjectionError",
        threadId,
        cause: { _tag: "ProjectionStoreReadError" },
      },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("rechecks ownership after the import reaches the commit transaction", () =>
  Effect.gen(function* () {
    const enteringTransaction = yield* Deferred.make<void>();
    const continueTransaction = yield* Deferred.make<void>();
    const source = candidate(CODEX_MODEL_SELECTION, "claimed-during-import");
    const importer = yield* makeImporter(
      [source],
      Deferred.succeed(enteringTransaction, undefined).pipe(
        Effect.andThen(Deferred.await(continueTransaction)),
      ),
    );
    const pending = yield* Effect.forkScoped(importer.run);
    yield* Deferred.await(enteringTransaction);
    // Commit ownership after all pre-transaction reads, before the import acquires SQLite.
    const ownerId = yield* seedOwner(source);
    yield* Deferred.succeed(continueTransaction, undefined);
    expect(yield* Fiber.join(pending)).toEqual({ importedCount: 0, skippedCount: 0 });
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    expect(yield* Effect.option(projections.getThread(importId(source)))).toEqual(Option.none());
    expect(yield* events.read({ threadId: importId(source) }).pipe(Stream.runCollect)).toEqual([]);
    expect(yield* runtimes.list()).toEqual([]);
    expect(importer.published).toEqual([]);
    expect(
      (yield* projections.getThreadRecords(ownerId, ["providerThreads"])).providerThreads[0]
        ?.appThreadId,
    ).toBe(ownerId);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "retries failed commits and runtime persistence without replaying committed history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "retry");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      yield* sql`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON orchestration_events WHEN NEW.event_type = 'message.updated' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
      expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
      expect(yield* runtimes.list()).toEqual([]);
      expect(importer.published).toEqual([]);
      yield* sql`DROP TRIGGER fail_import`;

      yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      const committed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      expect(committed).toHaveLength(6);
      expect(importer.published).toHaveLength(6);
      expect(yield* runtimes.list()).toEqual([]);
      yield* sql`DROP TRIGGER fail_runtime`;

      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(committed);
      expect(importer.published).toHaveLength(6);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
          (message) => message.text,
        ),
      ).toEqual(["Fix it", "Fixed"]);
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const cached = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    const recovered = candidate(CODEX_MODEL_SELECTION, "recovered");
    const initial = yield* makeImporter([cached, recovered]);
    expect(yield* initial.run).toEqual({ importedCount: 2, skippedCount: 0 });
    const before = yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect);
    // The file changed on disk but still holds the imported messages.
    recovered.source.size += 100;
    recovered.source.mtimeMs += 1;
    const duplicate = { ...recovered.source, filePath: "/tmp/duplicate.jsonl" };
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");
    const repeated = yield* makeImporter([
      { _tag: "AlreadyImported", source: cached.source },
      recovered,
      { _tag: "Duplicate", source: duplicate },
      fresh,
      { _tag: "Skipped", reason: "limit" },
    ]);

    expect(yield* repeated.run).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect)).toEqual(
      before,
    );
    expect(
      new Set(
        repeated.published.flatMap((stored) => ("event" in stored ? [stored.event.threadId] : [])),
      ),
    ).toEqual(new Set([importId(fresh)]));
    expect(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId: importId(recovered) })),
    ).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const deleteThread = Effect.fn(function* (threadId: ThreadId, eventId: string) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const thread = yield* projections.getThread(threadId);
  yield* sink.write({
    events: [
      {
        id: EventId.make(eventId),
        type: "thread.deleted",
        threadId,
        occurredAt: now,
        payload: { ...thread, deletedAt: now },
      },
    ],
  });
});

const messageTexts = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadRecords(threadId, ["messages"]),
  ).pipe(Effect.map(({ messages }) => messages.map((message) => message.text)));

it.effect("restores one deleted import from its transcript, and deleting it again clears it", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const source = candidate(CODEX_MODEL_SELECTION, "restored");
    const other = candidate(CODEX_MODEL_SELECTION, "stays-deleted");
    const kept = candidate(CODEX_MODEL_SELECTION, "never-deleted");
    const importer = yield* makeImporter([source, other, kept]);
    yield* importer.run;
    const threadId = importId(source);
    expect(yield* importer.listDeleted).toEqual({ threads: [] });
    yield* deleteThread(threadId, "first-deletion");
    yield* deleteThread(importId(other), "other-deletion");
    yield* maintenance.purgeDeletedThread(threadId);
    expect(yield* messageTexts(threadId)).toEqual([]);

    expect(yield* importer.listDeleted).toEqual({
      threads: [threadId, importId(other)].map((id) => ({
        threadId: id,
        provider: "codex",
        title: "Imported thread",
        updatedAt: timestamp,
      })),
    });
    // The second one is not purged yet; restoring finishes that first.
    for (const id of [threadId, importId(other)]) {
      expect(yield* importer.restore(id)).toEqual({ threadId: id });
      expect(yield* projections.getThread(id)).toMatchObject({
        deletedAt: null,
        title: "Imported thread",
      });
      expect(yield* messageTexts(id)).toEqual(["Fix it", "Fixed"]);
    }
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      status: "stopped",
      resumeCursor: { threadId: "restored" },
    });
    // A purge queued by the first deletion can still arrive.
    expect(yield* maintenance.purgeDeletedThread(threadId)).toBe(0);
    expect(yield* messageTexts(threadId)).toEqual(["Fix it", "Fixed"]);
    expect((yield* Effect.flip(importer.restore(threadId))).message).toContain(
      "is not a deleted import",
    );

    yield* deleteThread(threadId, "second-deletion");
    yield* maintenance.purgeDeletedThread(threadId);
    expect(yield* messageTexts(threadId)).toEqual([]);
    expect(yield* importer.restore(threadId)).toEqual({ threadId });
    expect(yield* messageTexts(threadId)).toEqual(["Fix it", "Fixed"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

// Queued teardown works by thread id, so it must not find the thread restored. The title is what
// a finished purge leaves, which a user can also type.
it.effect("does not restore a thread whose deletion still has work queued", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const source = candidate(CODEX_MODEL_SELECTION, "still-deleting");
    const importer = yield* makeImporter([source]);
    yield* importer.run;
    const threadId = importId(source);
    yield* sink.write({
      events: [
        {
          id: EventId.make("renamed"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* projections.getThread(threadId)),
            title: ProjectionMaintenance.DELETED_THREAD_TITLE,
          },
        },
      ],
    });
    yield* deleteThread(threadId, "deletion");
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:teardown', 'command:teardown', ${threadId}, 'provider-session.release',
        '{}', 'pending', ${timestamp}, ${timestamp}, ${timestamp}
      )
    `;

    expect(yield* Effect.flip(importer.restore(threadId))).toMatchObject({
      reason: "still-deleting",
    });
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);

    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
    expect(yield* importer.restore(threadId)).toEqual({ threadId });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("does not restore a session another thread took over, or without its transcript", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const source = candidate(CODEX_MODEL_SELECTION, "taken-over");
    const threadId = importId(source);
    const importer = yield* makeImporter([source]);
    yield* importer.run;
    yield* deleteThread(threadId, "deletion");
    yield* seedOwner(source);
    expect(yield* Effect.flip(importer.restore(threadId))).toMatchObject({ reason: "in-use" });
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);

    const gone = yield* makeImporter([]);
    expect(yield* gone.listDeleted).toEqual({ threads: [] });
    expect(yield* Effect.flip(gone.restore(threadId))).toMatchObject({
      reason: "transcript-missing",
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("does not restore a thread into a project deleted before the commit", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const source = candidate(CODEX_MODEL_SELECTION, "project-deleted");
    const threadId = importId(source);
    yield* (yield* makeImporter([source])).run;
    yield* deleteThread(threadId, "deletion");
    // As late as another writer can get in: the restore's own transaction is next.
    const importer = yield* makeImporter(
      [source],
      sql`UPDATE projection_projects SET deleted_at = ${timestamp}`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    );
    expect(yield* Effect.flip(importer.restore(threadId))).toMatchObject({
      _tag: "AgentSessionImportProjectNotFoundError",
    });
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a restore waits for whatever holds the thread's lock", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadCommands = yield* ThreadCommandExecutor.make;
    const source = candidate(CODEX_MODEL_SELECTION, "locked");
    const threadId = importId(source);
    const importer = yield* makeImporter([source], undefined, undefined, threadCommands);
    yield* importer.run;
    yield* deleteThread(threadId, "deletion");
    const locked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* threadCommands
      .withLock(
        threadId,
        Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(locked);
    const restore = yield* importer.restore(threadId).pipe(Effect.forkScoped);
    // Far more turns than an unlocked restore needs to finish.
    for (let turn = 0; turn < 500; turn++) {
      yield* sql`SELECT 1`;
      yield* Effect.yieldNow;
    }
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    expect(yield* Fiber.join(restore)).toEqual({ threadId });
    expect((yield* projections.getThread(threadId)).deletedAt).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

/** A project with a linked worktree, and a repository of its own inside each folder in `nested`. */
const checkpointWorkspace = Effect.fn(function* (sessionId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-" }));
  const root = path.join(base, "project");
  const worktree = path.join(base, "worktree");
  const nested = path.join(worktree, "nested");
  const driver = yield* GitVcsDriver.makeVcsDriverShape();
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const init = Effect.fn(function* (cwd: string) {
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* git(cwd, ["config", "core.autocrlf", "false"]);
    yield* fs.writeFileString(path.join(cwd, "file.txt"), "committed\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial"]);
  });
  yield* init(root);
  yield* git(root, ["worktree", "add", "-b", "feature", worktree]);
  yield* init(nested);
  const context = yield* Layer.build(
    CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefs(),
          CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer)),
          Layer.mock(WorkspaceFolders.WorkspaceFolders)({
            forThread: ({ worktreePath }) =>
              Effect.succeed({
                folders:
                  worktreePath === worktree
                    ? [{ name: "nested", path: nested, isGitRepository: true }]
                    : [],
                extraRoots: [],
              }),
            submodules: () => Effect.succeed([]),
          }),
        ),
      ),
    ),
  );
  const checkpoints = Context.get(context, CheckpointService.CheckpointServiceV2);
  const source = candidate(CODEX_MODEL_SELECTION, sessionId);
  const threadId = importId(source);
  /** The thread's first run: `edit` is what its agent does. */
  const runOnce = Effect.fn(function* (cwd: string, edit: Effect.Effect<void, PlatformError>) {
    const runId = RunId.make(`run:${sessionId}`);
    const rootNodeId = NodeId.make(`node:${sessionId}`);
    const scope = yield* checkpoints.prepareRootRunScope({
      threadId,
      runId,
      rootNodeId,
      providerThreadId: ProviderThreadId.make(`provider-thread:${sessionId}`),
      cwd,
      createdAt: now,
    });
    const thread = { projectId, worktreePath: cwd === root ? null : cwd };
    yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
    yield* edit;
    const baseline = yield* checkpoints.materializeBaselineCheckpoint({
      scope,
      ordinalWithinScope: 0,
      nodeId: rootNodeId,
      capturedAt: now,
    });
    const id = `${sessionId}:${yield* sql`SELECT 1 FROM orchestration_events`.pipe(Effect.map((rows) => rows.length))}`;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${id}:scope`),
          type: "checkpoint-scope.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          occurredAt: now,
          payload: scope,
        },
        {
          id: EventId.make(`${id}:baseline`),
          type: "checkpoint.captured",
          threadId,
          nodeId: rootNodeId,
          occurredAt: now,
          payload: baseline,
        },
      ],
    });
    return { scope, baseline, thread };
  });
  const checkpointRows = sql<{ readonly id: string }>`
    SELECT scope_id AS id FROM orchestration_v2_projection_checkpoint_scopes
    UNION ALL SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints
  `.pipe(Effect.map((rows) => rows.length));
  const refs = (cwd: string) => git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/"]);
  return {
    fs,
    path,
    root,
    worktree,
    nested,
    git,
    checkpoints,
    source: { ...source, worktree: { path: worktree, branch: "feature" } },
    sourceInRoot: source,
    threadId,
    runOnce,
    checkpointRows,
    refs,
  };
});
const layerCheckpointWorkspace = Layer.mergeAll(
  persistence,
  VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  NodeCrypto.layer,
);

it.effect("rewinding a restored thread to its start keeps edits made after the deletion", () =>
  Effect.gen(function* () {
    const test = yield* checkpointWorkspace("rewound");
    const { fs, path, worktree, nested, checkpoints, threadId } = test;
    const importer = yield* makeImporter(
      [test.source],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { root: test.root, checkpoints },
    );
    yield* importer.run;
    const files = [worktree, nested].map((folder) => path.join(folder, "file.txt"));
    const write = (text: string) =>
      Effect.forEach(files, (file) => fs.writeFileString(file, text), { discard: true });
    const read = Effect.forEach(files, (file) => fs.readFileString(file));

    yield* write("before the first run\n");
    const first = yield* test.runOnce(worktree, write("first agent\n"));
    // What a rewind that failed halfway leaves; a later rewind would take it for the folder's state.
    yield* test.git(worktree, [
      "update-ref",
      first.baseline.ref.replace("ordinal/0", "pre-rewind"),
      first.baseline.ref,
    ]);
    expect(yield* test.refs(worktree)).toContain("ordinal/0");
    expect(yield* test.refs(nested)).toContain("ordinal/0");
    // Another home that imported the session left this before ref names carried the home.
    const names = yield* CheckpointRefs.CheckpointRefs.pipe(
      Effect.provide(CheckpointRefsTestkit.layerCheckpointRefs()),
    );
    const otherHome = `${yield* names.legacyScopePrefix(first.scope.id)}/ordinal/0`;
    yield* test.git(worktree, ["update-ref", otherHome, "HEAD"]);
    yield* deleteThread(threadId, "deletion");
    yield* write("edited after the deletion\n");

    expect(yield* importer.restore(threadId)).toEqual({ threadId });
    expect.soft([yield* test.refs(worktree), yield* test.refs(nested)]).toEqual([otherHome, ""]);
    expect.soft(yield* test.checkpointRows).toBe(0);

    const { scope, baseline, thread } = yield* test.runOnce(worktree, write("second agent\n"));
    const [repository] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
    const repositoryBaseline = yield* checkpoints.materializeBaselineCheckpoint({
      scope: repository!,
      ordinalWithinScope: 0,
      nodeId: scope.nodeId!,
      capturedAt: now,
    });
    yield* checkpoints.restore({
      targets: [
        { scope, checkpoint: baseline },
        { scope: repository!, checkpoint: repositoryBaseline },
      ],
      scopes: [scope, repository!],
    });
    expect(yield* read).toEqual(["edited after the deletion\n", "edited after the deletion\n"]);
  }).pipe(Effect.scoped, Effect.provide(layerCheckpointWorkspace)),
);

it.effect("restores after the thread's worktree is gone, clearing its repository's snapshots", () =>
  Effect.gen(function* () {
    const test = yield* checkpointWorkspace("worktree-removed");
    const importer = yield* makeImporter(
      [test.sourceInRoot],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { root: test.root, checkpoints: test.checkpoints },
    );
    yield* importer.run;
    yield* test.runOnce(test.worktree, Effect.void);
    yield* deleteThread(test.threadId, "deletion");
    yield* test.git(test.root, ["worktree", "remove", "--force", test.worktree]);
    expect(yield* test.refs(test.root)).toContain("ordinal/0");
    expect(yield* importer.restore(test.threadId)).toEqual({ threadId: test.threadId });
    expect(yield* test.refs(test.root)).toBe("");
  }).pipe(Effect.scoped, Effect.provide(layerCheckpointWorkspace)),
);

/** A deleted import whose run left a record of the repository in its worktree. */
const deletedWithRepository = Effect.fn(function* (sessionId: string) {
  const test = yield* checkpointWorkspace(sessionId);
  const { fs, path, nested, threadId } = test;
  const sink = yield* EventSink.EventSinkV2;
  const importer = yield* makeImporter(
    [test.source],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { root: test.root, checkpoints: test.checkpoints },
  );
  yield* importer.run;
  yield* fs.writeFileString(path.join(nested, "file.txt"), "uncommitted\n");
  const { scope, thread } = yield* test.runOnce(test.worktree, Effect.void);
  const [repository] = yield* test.checkpoints.repositoryScopes({ rootScope: scope, ...thread });
  yield* sink.write({
    events: [
      {
        id: EventId.make("repository-scope"),
        type: "checkpoint-scope.created",
        threadId,
        nodeId: scope.nodeId!,
        occurredAt: now,
        payload: repository!,
      },
    ],
  });
  yield* deleteThread(threadId, "deletion");
  return { ...test, importer };
});

it.effect("does not restore a thread while a repository's old snapshots cannot be cleared", () =>
  Effect.gen(function* () {
    const test = yield* deletedWithRepository("repository-unreadable");
    const { fs, path, nested, threadId, importer } = test;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const rows = yield* test.checkpointRows;

    // As a deinitialized submodule: Git answers from the enclosing repository instead.
    yield* fs.rename(path.join(nested, ".git"), path.join(test.root, "..", "kept.git"));
    expect(yield* Effect.flip(importer.restore(threadId))).toMatchObject({
      reason: "still-deleting",
    });
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);
    expect(yield* test.checkpointRows).toBe(rows);

    yield* fs.rename(path.join(test.root, "..", "kept.git"), path.join(nested, ".git"));
    expect(yield* test.refs(nested)).toContain("ordinal/0");
    expect(yield* importer.restore(threadId)).toEqual({ threadId });
    expect(yield* test.refs(nested)).toBe("");
  }).pipe(Effect.scoped, Effect.provide(layerCheckpointWorkspace)),
);

it.effect("restores a thread whose repository folder is gone, with its root scope cleaned", () =>
  Effect.gen(function* () {
    const { fs, nested, threadId, importer, checkpointRows } =
      yield* deletedWithRepository("repository-removed");
    const sql = yield* SqlClient.SqlClient;
    // Storage cleanup drops the root scope once its refs are gone, and keeps this one for good.
    yield* sql`
      DELETE FROM orchestration_v2_projection_checkpoint_scopes
      WHERE json_type(payload_json, '$.repositoryPath') IS NULL
    `;
    yield* fs.remove(nested, { recursive: true });
    expect(yield* importer.restore(threadId)).toEqual({ threadId });
    expect(yield* checkpointRows).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layerCheckpointWorkspace)),
);

// Importing a whole project must not undo deletions; restoring is a choice per thread.
it.effect("re-importing a deleted thread's session leaves the thread deleted", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const source = candidate(CODEX_MODEL_SELECTION, "deleted-import");
    const importer = yield* makeImporter([source]);
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });

    const threadId = importId(source);
    const thread = yield* projections.getThread(threadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now },
        },
      ],
    });

    expect((yield* importer.run).importedCount).toBe(0);
    expect((yield* projections.getThread(threadId)).deletedAt).toEqual(now);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("leaves a conversation another project already imported as it is", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "owned-by-another-project");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const thread = yield* projections.getThread(threadId);
    const otherProjectId = ProjectId.make("project:other");
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:moved`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, projectId: otherProjectId },
        },
      ],
    });
    const before = yield* events.read({ threadId }).pipe(Stream.runCollect);

    const changed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    changed.source.size = 200;
    changed.thread.messages.push({ role: "user", text: "Newer", createdAt: timestamp });
    expect(yield* (yield* makeImporter([changed])).run).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(before);
    expect((yield* projections.getThread(threadId)).projectId).toBe(otherProjectId);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("does not import the conversation a thread left for its compacted copy", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const sourceId = "7a1c0c5e-5a53-4f0e-9a0e-0a4f6a1f0002";
    const owner = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a1c0c5e-5a53-4f0e-9a0e-0a4f6a1f0001",
      "claudeAgent",
    );
    const ownerId = yield* seedOwner(owner);
    const providerThread = (yield* projections.getThreadRecords(ownerId, ["providerThreads"]))
      .providerThreads[0]!;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${ownerId}:compacted`),
          type: "provider-thread.updated",
          threadId: ownerId,
          occurredAt: now,
          payload: { ...providerThread, compactedFromNativeIds: ["earlier-source", sourceId] },
        },
      ],
    });

    const source = candidate(CLAUDE_MODEL_SELECTION, sourceId, "claudeAgent");
    const unrelated = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a1c0c5e-5a53-4f0e-9a0e-0a4f6a1f0003",
      "claudeAgent",
    );
    expect((yield* (yield* makeImporter([source, unrelated])).run).importedCount).toBe(1);
    expect(yield* Effect.option(projections.getThread(importId(source)))).toEqual(Option.none());
    expect((yield* projections.getThread(importId(unrelated))).id).toBe(importId(unrelated));
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("certifies new native history only with its messages after a partial import retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const original = candidate(CODEX_MODEL_SELECTION, "partial-retry");
    const threadId = importId(original);
    const importer = yield* makeImporter([original]);
    yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    yield* sql`DROP TRIGGER fail_runtime`;
    expect(yield* runtimes.list()).toEqual([]);
    const continued = candidate(CODEX_MODEL_SELECTION, original.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );
    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue outside T3", "Native continuation"]);
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      runtimePayload: { importedTranscripts: [continued.source] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import updates how full an imported thread's context is", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    first.thread.contextTokens = 100_000;
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    // The window a client opens the thread with.
    const usedTokens = projections
      .getThreadSnapshotWindow(threadId, { rowLimit: 10 })
      .pipe(
        Effect.map(({ projection }) => projection.providerThreads[0]?.contextUsage?.usedTokens),
      );
    expect(yield* usedTokens).toBe(100_000);

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.contextTokens = 300_000;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );
    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    expect(yield* usedTokens).toBe(300_000);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import does not count a continued thread as skipped when nothing is missing", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-here");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;

    // A turn run here, then a transcript window that no longer reaches back to "Fixed".
    const turn = [
      { role: "user" as const, text: "Continue here", createdAt: timestamp },
      { role: "assistant" as const, text: "Continued here", createdAt: timestamp },
    ];
    yield* sink.write({
      events: turn.flatMap((message, index) =>
        ImportedHistory.importedMessageEvents({
          prefix: "turn",
          threadId,
          index: index + 2,
          message,
        }),
      ),
    });
    const windowed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    windowed.source.size = 300;
    windowed.source.mtimeMs = 4;
    windowed.thread.messages.splice(1, 1, ...turn);

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue here", "Continued here"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import counts a transcript with the same messages in another order as skipped", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(CODEX_MODEL_SELECTION, "reordered");
    yield* (yield* makeImporter([first])).run;
    yield* startRun(importId(first));

    const reordered = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    reordered.source.mtimeMs = 4;
    reordered.thread.messages.reverse();
    expect(yield* (yield* makeImporter([reordered])).run).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect(
      (yield* projections.getThreadRecords(importId(first), ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const startRun = Effect.fn(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread } = yield* projections.getThreadRecords(threadId, []);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:run`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RunId.make(`${threadId}:run`),
          threadId,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${threadId}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
});

function continuedOutside(first: ReturnType<typeof candidate>) {
  const continued = structuredClone(first);
  continued.source.size = 200;
  continued.source.mtimeMs = 3;
  continued.thread.messages.push(
    { role: "user", text: "Continue in the terminal", createdAt: timestamp },
    { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
  );
  return continued;
}

it.effect("re-import brings a continued transcript into an import thread with no runs", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-outside");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const continued = continuedOutside(first);

    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    const expected = ["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"];
    expect(yield* messageTexts(threadId)).toEqual(expected);

    // A capped window moves every later message into another slot.
    const windowed = continuedOutside(continued);
    windowed.source.size = 300;
    windowed.thread.messages.splice(1, 2);
    windowed.thread.messages.push({ role: "user", text: "Thanks", createdAt: timestamp });
    windowed.thread.omittedMessageCount = 2;
    expect(yield* (yield* makeImporter([windowed])).run).toMatchObject({ skippedCount: 0 });
    const windowedTexts = windowed.thread.messages.map((message) => message.text);
    expect((yield* messageTexts(threadId)).toSorted()).toEqual(windowedTexts.toSorted());
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    expect(
      turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) => ("text" in item ? [item.text] : [])),
    ).toEqual(windowedTexts);
    expect(turnItems.filter((item) => item.type === "system_notice")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const minute = (value: number) => `2026-09-01T10:${String(value).padStart(2, "0")}:00.000Z`;

const messageTimes = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadRecords(threadId, ["messages"]),
  ).pipe(
    Effect.map(({ messages }) =>
      messages.map(({ text, createdAt }) => [text, DateTime.formatIso(createdAt)]),
    ),
  );

const timesOf = ({ thread }: ReturnType<typeof candidate>) =>
  thread.messages.map(({ text, createdAt }) => [text, createdAt]);

/** A transcript whose capped window moved: slot 2 holds a later "ok" than it did before. */
function shiftedWindow(sessionId: string) {
  const first = candidate(CODEX_MODEL_SELECTION, sessionId);
  first.thread.messages = [
    { role: "user", text: "Fix it", createdAt: minute(0) },
    { role: "assistant", text: "Fixed", createdAt: minute(1) },
    { role: "user", text: "ok", createdAt: minute(2) },
    { role: "assistant", text: "Tested", createdAt: minute(3) },
  ];
  const windowed = structuredClone(first);
  windowed.source.size = 300;
  windowed.source.mtimeMs = 4;
  windowed.thread.omittedMessageCount = 3;
  windowed.thread.messages = [
    { role: "user", text: "Fix it", createdAt: minute(0) },
    { role: "assistant", text: "Pushed", createdAt: minute(5) },
    { role: "user", text: "ok", createdAt: minute(6) },
    { role: "assistant", text: "Merged", createdAt: minute(7) },
  ];
  return { first, windowed };
}

it.effect("re-import gives a repeated message in a shifted window its own time", () =>
  Effect.gen(function* () {
    const { first, windowed } = shiftedWindow("shifted-window");
    yield* (yield* makeImporter([first])).run;

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    // Every message's time decides its place once the thread is read back after a restart.
    expect(yield* messageTimes(importId(first))).toEqual(timesOf(windowed));
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect.each([
  { name: "out of order", texts: ["Fix it", "Pushed", "ok", "Merged"] },
  { name: "in order", texts: ["Fix it", "ok", "ok", "ok"] },
])("re-import puts right an old time stored earlier, with the messages $name", ({ texts }) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { windowed } = shiftedWindow("stale-time");
    windowed.thread.messages.forEach((message, index) => {
      message.text = texts[index]!;
    });
    const threadId = importId(windowed);
    yield* (yield* makeImporter([windowed])).run;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:stale-time`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: { ...messages[2]!, createdAt: DateTime.makeUnsafe(minute(2)) },
        },
      ],
    });

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(yield* messageTimes(threadId)).toEqual(timesOf(windowed));
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import records a thread that has runs by its messages, whatever their times", () =>
  Effect.gen(function* () {
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const first = candidate(CODEX_MODEL_SELECTION, "times-with-runs");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    yield* startRun(threadId);
    const retimed = structuredClone(first);
    retimed.source.size = 200;
    for (const message of retimed.thread.messages) message.createdAt = minute(5);

    expect(yield* (yield* makeImporter([retimed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      runtimePayload: { importedTranscripts: [retimed.source] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import leaves an import thread that has runs at its stored messages", () =>
  Effect.gen(function* () {
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-app");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    yield* startRun(threadId);

    expect(yield* (yield* makeImporter([continuedOutside(first)])).run).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect(yield* messageTexts(threadId)).toEqual(["Fix it", "Fixed"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import leaves a run-less thread that holds messages from elsewhere", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-v1");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    yield* sink.write({
      events: ImportedHistory.importedMessageEvents({
        prefix: "migration:v1",
        threadId,
        index: 2,
        message: { role: "user", text: "Continue in V1", createdAt: timestamp },
      }),
    });

    expect(yield* (yield* makeImporter([continuedOutside(first)])).run).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect(yield* messageTexts(threadId)).toEqual(["Fix it", "Fixed", "Continue in V1"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect.each([
  { change: "deleted", transcript: "continued" },
  { change: "deleted", transcript: "unchanged" },
  { change: "no longer an import", transcript: "unchanged" },
])("re-import skips a thread $change while its $transcript transcript is read", (scenario) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const first = candidate(CODEX_MODEL_SELECTION, "deleted-meanwhile");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    const commands = yield* ThreadCommandExecutor.make;
    const reread =
      scenario.transcript === "continued" ? continuedOutside(first) : structuredClone(first);
    reread.source.size = 200;
    const importer = yield* makeImporter([reread], undefined, undefined, {
      ...commands,
      withLock: (id, effect) =>
        sink
          .write({
            events: [
              scenario.change === "deleted"
                ? {
                    id: EventId.make(`${threadId}:deleted`),
                    type: "thread.deleted",
                    threadId,
                    occurredAt: now,
                    payload: { ...thread, deletedAt: now },
                  }
                : {
                    id: EventId.make(`${threadId}:native`),
                    type: "thread.metadata-updated",
                    threadId,
                    occurredAt: now,
                    payload: { ...thread, historyOrigin: "native" },
                  },
            ],
          })
          .pipe(Effect.orDie, Effect.andThen(commands.withLock(id, effect))),
    });

    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    expect(yield* messageTexts(threadId)).toEqual(["Fix it", "Fixed"]);
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      runtimePayload: { importedTranscripts: [first.source] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("does not record a changed transcript as imported without its new messages", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "6f1c2a7e-3b4d-4e5f-9a8b-1c2d3e4f5a6b",
      "claudeAgent",
    );
    const threadId = importId(first);
    expect(yield* (yield* makeImporter([first])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue", createdAt: timestamp },
      { role: "assistant", text: "Continued", createdAt: timestamp },
    );
    yield* (yield* makeImporter([continued])).run;

    const recorded = AgentSessionScanner.decodeImportedTranscriptPayload(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimePayload,
    ).pipe(Option.getOrThrow).importedTranscripts;
    const texts = (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
      (message) => message.text,
    );
    expect({
      recordsChangedTranscript: recorded?.some((source) => source.size === 200) ?? false,
      showsNewMessages: texts.includes("Continued"),
    }).not.toEqual({ recordsChangedTranscript: true, showsNewMessages: false });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "copies native session history into the imported thread once, retrying a failed read",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "native-history");
      const threadId = yield* seedOwner(source);
      const resolved: Array<ProviderInstanceId> = [];
      const opened: Array<ProviderAdapter.ProviderAdapterV2OpenSessionInput> = [];
      let closed = false;
      let failRead = true;
      const replayed = (role: "user" | "assistant", text: string) => ({
        createdBy: role === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        id: MessageId.make(`replayed:${text}`),
        threadId,
        runId: null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      });
      const adapter = {
        openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened.push(input);
              return {
                providerSession: { capabilities: { threads: { canReadThreadSnapshot: true } } },
                readThreadSnapshot: ({ providerThread }) =>
                  failRead
                    ? Effect.fail(
                        new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                          driver: providerThread.driver,
                          providerThreadId: providerThread.id,
                        }),
                      )
                    : Effect.succeed({
                        providerThread,
                        providerTurns: [],
                        runtimeRequests: [],
                        reasoningMessageIds: [MessageId.make("replayed:Check the build log")],
                        messages: [
                          replayed("user", "Fix the build"),
                          replayed("assistant", "Check the build log"),
                          replayed("assistant", "Fixed it"),
                          replayed("assistant", " "),
                        ],
                      }),
              } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">;
            }),
            () =>
              Effect.sync(() => {
                closed = true;
              }),
          ),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
      const importer = yield* makeImporter([], Effect.void, (instanceId) =>
        Effect.sync(() => {
          resolved.push(instanceId);
          return adapter;
        }),
      );

      const importHistory = importer.importNativeHistory({
        threadId,
        workspaceRoot: "/workspace/project",
      });

      expect((yield* Effect.flip(importHistory))._tag).toBe(
        "ProviderAdapterReadThreadSnapshotError",
      );
      expect(closed).toBe(true);
      expect(
        (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
      ).toBeUndefined();

      failRead = false;
      expect(yield* importHistory).toBe(3);
      expect(resolved).toEqual([
        CODEX_MODEL_SELECTION.instanceId,
        CODEX_MODEL_SELECTION.instanceId,
      ]);
      expect(opened[1]).toMatchObject({
        threadId,
        initialNativeThreadId: source.source.providerSessionId,
        requireExistingSession: true,
        runtimePolicy: { cwd: "/workspace/project" },
      });
      // Forks keep run-less history only for this origin.
      expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
        "v1_import",
      );
      expect(yield* importHistory).toBe(0);
      expect(opened).toHaveLength(2);
      const page = yield* projections.getTimelinePage(threadId, { view: "activity", limit: 10 });
      expect(
        page.items.map(({ item }) => [
          item.type,
          item.runId,
          "text" in item ? item.text : undefined,
        ]),
      ).toEqual([
        ["user_message", null, "Fix the build"],
        ["reasoning", null, "Check the build log"],
        ["assistant_message", null, "Fixed it"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("keeps a resume-only session's ACP history pending until it can be replayed", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "resume-only"));
    let canReadThreadSnapshot = false;
    const adapter = {
      openSession: () =>
        Effect.succeed({
          providerSession: { capabilities: { threads: { canReadThreadSnapshot } } },
          readThreadSnapshot: ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              reasoningMessageIds: [],
              messages: [],
            }),
        } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = importer.importNativeHistory({
      threadId,
      workspaceRoot: "/workspace/project",
    });

    expect(yield* Effect.result(importHistory)).toMatchObject({ _tag: "Failure" });
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();

    canReadThreadSnapshot = true;
    expect(yield* importHistory).toBe(0);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = {
      openSession: () =>
        Effect.suspend(() => {
          if (!closed) {
            return Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true;
              }),
            ).pipe(
              Effect.andThen(Deferred.succeed(opened, undefined)),
              Effect.andThen(Effect.never),
            );
          }
          return Effect.succeed({
            providerSession: { capabilities: { threads: { canReadThreadSnapshot: true } } },
            readThreadSnapshot: ({ providerThread }) =>
              Effect.succeed({
                providerThread,
                providerTurns: [],
                runtimeRequests: [],
                messages: [
                  {
                    createdBy: "user",
                    creationSource: "provider",
                    id: MessageId.make("replayed:hang"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: "user",
                    text: "Fix the build",
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
              }),
          } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">);
        }),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = coordinator.withSessionMutation(
      importer.importNativeHistory({ threadId, workspaceRoot: "/workspace/project" }),
    );

    const importing = yield* importHistory.pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(opened);
    // Any other ACP import or delete waits for the same lock.
    const next = yield* coordinator
      .withSessionMutation(Effect.succeed("next"))
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");

    expect((yield* Fiber.join(importing))._tag).toBe("TimeoutError");
    expect(closed).toBe(true);
    expect(yield* Fiber.join(next)).toBe("next");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();
    expect(yield* importHistory).toBe(1);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(persistence, AcpRegistryRuntimeCoordinator.layer)),
  ),
);

/**
 * Runs a thread command that read the thread before the history load ended and
 * writes once the importer is about to commit, as an unserialized write would.
 */
const importDuringCommand = Effect.fn(function* (
  name: string,
  command: (thread: OrchestrationV2AppThread) => ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, name));
  const lock = yield* ThreadCommandExecutor.make;
  const loaded = yield* Deferred.make<void>();
  const importerCommitting = yield* Deferred.make<void>();
  const commandWritten = yield* Deferred.make<void>();
  const committing = Deferred.succeed(importerCommitting, undefined);
  const adapter = {
    openSession: () =>
      Effect.succeed({
        providerSession: { capabilities: { threads: { canReadThreadSnapshot: true } } },
        readThreadSnapshot: ({ providerThread }) =>
          Deferred.await(loaded).pipe(
            Effect.as({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [
                {
                  createdBy: "user" as const,
                  creationSource: "provider" as const,
                  id: MessageId.make(`replayed:${name}`),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user" as const,
                  text: "Fix the build",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
          ),
      } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
  const importer = yield* makeImporter(
    [],
    committing.pipe(Effect.andThen(Deferred.await(commandWritten))),
    () => Effect.succeed(adapter),
    {
      ...lock,
      withLock: (key, effect) => committing.pipe(Effect.andThen(lock.withLock(key, effect))),
    },
  );
  const commanding = yield* Effect.forkScoped(
    lock.withLock(
      threadId,
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        yield* Deferred.succeed(loaded, undefined);
        yield* Deferred.await(importerCommitting);
        yield* sink.write({ events: command(thread) });
        yield* Deferred.succeed(commandWritten, undefined);
      }),
    ),
  );
  const imported = yield* importer.importNativeHistory({
    threadId,
    workspaceRoot: "/workspace/project",
  });
  yield* Fiber.join(commanding);
  const records = yield* projections.getThreadRecords(threadId, ["runs"]);
  const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
  return { imported, thread: records.thread, runs: records.runs, items: page.items };
});

it.effect("keeps a thread edit made while the native history loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("renamed-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:renamed`),
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: "Renamed" },
      },
    ]);
    expect(result.imported).toBe(1);
    expect(result.thread.title).toBe("Renamed");
    expect(result.thread.historyOrigin).toBe("v1_import");
    expect(result.items).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("skips the native history when a run starts while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("run-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:run`),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("skips the native history when the thread is deleted while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("deleted-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:deleted`),
        type: "thread.deleted",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, deletedAt: now, updatedAt: now },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.thread.deletedAt).toEqual(now);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const source = candidate(CODEX_MODEL_SELECTION, "ceiling");
    const threadId = importId(source);
    const importer = yield* makeImporter(
      [source],
      Effect.void,
      undefined,
      undefined,
      ServerSettings.layerTest(
        { defaultRuntimeMode: "full-access" },
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      ),
    );
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    expect((yield* projections.getThread(threadId)).runtimeMode).toBe("auto-accept-edits");
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimeMode).toBe(
      "auto-accept-edits",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("repeated imports reach linked-worktree sessions behind the scan budget", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-import-worktree-budget-" });
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const worktreeGitDir = path.join(repo, ".git", "worktrees", "feature");
    yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
    yield* fs.makeDirectory(worktree);
    yield* fs.writeFileString(path.join(repo, ".git", "config"), "[core]\n");
    yield* fs.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
    yield* fs.writeFileString(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/feature\n");
    yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);

    const claudeHome = path.join(root, "claude");
    const codexHome = path.join(root, "codex");
    const sessions = path.join(codexHome, "sessions", "2026", "09", "01");
    yield* fs.makeDirectory(sessions, { recursive: true });
    const nowMs = DateTime.toEpochMillis(now);
    yield* TestClock.setTime(nowMs);
    // One more session than the 100-transcript scan budget, all run in the linked worktree.
    for (let index = 0; index < 101; index++) {
      const file = path.join(sessions, `rollout-${String(index).padStart(3, "0")}.jsonl`);
      const records = [
        { type: "session_meta", payload: { id: `session-${index}`, cwd: worktree } },
        { type: "event_msg", payload: { type: "user_message", message: `Request ${index}` } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done" }],
          },
        },
      ];
      yield* fs.writeFileString(
        file,
        records.map((record) => JSON.stringify(record) + "\n").join(""),
      );
      const modifiedAtSeconds = nowMs / 1000 - (index + 1);
      yield* fs.utimes(file, modifiedAtSeconds, modifiedAtSeconds);
    }

    const scannerContext = yield* Layer.build(
      AgentSessionScanner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(claudeHome, { prefix: "t3-import-budget-config-" }),
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: claudeHome },
                },
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHome },
                },
                // Keeps the default Pi instance off the developer's real ~/.pi.
                [ProviderInstanceId.make("pi")]: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: false,
                  config: {},
                },
              },
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
            Layer.succeed(
              ProviderSessionRuntime.ProviderSessionRuntimeRepository,
              yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            ),
          ),
        ),
      ),
    );
    const importer = yield* makeImporter([], Effect.void, undefined, undefined, undefined, {
      workspaceRoot: repo,
      scanner: Context.get(scannerContext, AgentSessionScanner.AgentSessionScanner),
    });

    expect(yield* importer.run).toEqual({ importedCount: 100, skippedCount: 1 });
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    const oldest = yield* ProjectionStore.ProjectionStoreV2.pipe(
      Effect.flatMap((projections) =>
        projections.getThread(ThreadId.make("import:codex:session-100")),
      ),
    );
    expect(oldest.worktreePath).toBe(worktree);

    // A deleted import comes back however many newer sessions there are.
    yield* deleteThread(oldest.id, "deletion");
    expect((yield* importer.listDeleted).threads.map((thread) => thread.threadId)).toEqual([
      oldest.id,
    ]);
    expect(yield* importer.restore(oldest.id)).toEqual({ threadId: oldest.id });

    // Without its folder nothing says which project the session belongs to.
    yield* deleteThread(oldest.id, "second-deletion");
    yield* fs.remove(worktree, { recursive: true });
    expect(yield* importer.listDeleted).toEqual({ threads: [], worktreeMissingCount: 1 });
    expect(yield* Effect.flip(importer.restore(oldest.id))).toMatchObject({
      reason: "worktree-missing",
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
