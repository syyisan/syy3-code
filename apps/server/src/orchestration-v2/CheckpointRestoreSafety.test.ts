import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import { isolationReads } from "./CheckpointRestoreSafety.testkit.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";

it.effect.each([
  "nested",
  "ancestor",
  "provider",
  "sibling",
  "shared-provider",
  "conversation",
] as const)("preserves overlapping workspace files, owner=%s", (owner) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-" });
    const cwd = path.join(parent, "worktree");
    const nested = path.join(cwd, "nested");
    const sibling = path.join(parent, "worktree2");
    yield* fs.makeDirectory(nested, { recursive: true });
    yield* fs.makeDirectory(sibling);
    const otherFile = path.join(nested, "other-thread.txt");
    yield* fs.writeFileString(otherFile, "other thread's uncommitted work");
    const threadId = ThreadId.make("restore-current");
    const otherId = ThreadId.make("restore-other");
    const projectId = ProjectId.make("restore-project");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    const calls: string[] = [];
    const providerThread = {
      id: providerThreadId,
      providerSessionId,
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "restore-native-thread" },
    };
    const otherThread = {
      id: otherId,
      projectId,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: otherId },
      worktreePath:
        owner === "ancestor" || owner === "conversation"
          ? parent
          : owner === "nested"
            ? nested
            : sibling,
    };
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath: cwd,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId, model: "test" },
        deletedAt: null,
      },
      providerThread,
      providerSession: undefined,
      providerTurns: [],
      rootNodes: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      checkpoint: {
        id: checkpointId,
        scopeId,
        status: "ready",
        runId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
      },
      scope: { id: scopeId, cwd },
      runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const layerTest = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic-worktrees" } as never),
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          Layer.mock(GitWorkflowService.GitWorkflowService)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection.thread),
            getCheckpointRollbackContext: () => Effect.succeed(projection),
            ...isolationReads([otherThread]),
            getLiveSessionCwds: () =>
              Effect.succeed(new Map(owner === "provider" ? [[otherId, [{ cwd: nested }]]] : [])),
          }),
          Layer.mock(CheckpointServiceV2)({
            discardRepositorySnapshots: () => Effect.void,
            restore: () =>
              Effect.gen(function* () {
                calls.push("files");
                yield* fs.remove(otherFile).pipe(Effect.orDie);
              }),
          }),
          Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
          Layer.mock(ProviderSessionManagerV2)({
            open: () =>
              Effect.succeed({
                rollbackThread: () =>
                  Effect.sync(() => {
                    calls.push("provider");
                    return { providerThread };
                  }),
              } as never),
          }),
          Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ),
      ),
    );
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
      Effect.provide(layerTest),
    );
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);
    if (rejected) {
      const error = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.flip);
      assert.equal(error.reason, "shared-workspace");
      assert.deepEqual(calls, []);
      assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
    } else {
      yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
      assert.deepEqual(calls, restoreFiles ? ["provider", "files"] : ["provider"]);
      assert.equal(yield* fs.exists(otherFile), !restoreFiles);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets rollback recreate a worktree storage cleanup removed", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-removed-" });
    const worktreePath = path.join(parent, "worktree");
    const isolated = yield* isCheckpointRestoreIsolated(
      { id: ThreadId.make("restore-removed"), worktreePath },
      { cwd: worktreePath },
      null,
      {
        fileSystem,
        path,
        projections: isolationReads([]) as never,
        projects: {} as never,
      },
    );
    assert.isTrue(isolated);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts a task folder's repository worktrees as part of what a restore changes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-task-folder-" }),
    );
    // The worktrees directory is reached through a symlink; the other thread holds the real path.
    const real = path.join(parent, "real", "task");
    const named = path.join(parent, "linked", "task");
    yield* fileSystem.makeDirectory(path.join(real, "shop"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(real, "web"));
    yield* fileSystem.symlink(path.join(parent, "real"), path.join(parent, "linked"));
    const worktreePath = path.join(named, "shop");
    const other = {
      id: ThreadId.make("restore-task-folder-other"),
      projectId: ProjectId.make("restore-project"),
      deletedAt: null,
      worktreePath: path.join(real, "web"),
      activeRunId: null,
      lineage: {},
    };
    const isolated = (repositories: ReadonlyArray<string>) =>
      isCheckpointRestoreIsolated(
        { id: ThreadId.make("restore-task-folder"), worktreePath },
        { cwd: path.join(real, "shop") },
        {
          repositories: repositories.map((folder) => ({
            repositoryPath: "/tracked/web",
            worktreePath: folder,
            name: "web",
          })),
        },
        {
          fileSystem,
          path,
          projections: {
            ...isolationReads([other]),
            getCheckpointContext: () => Effect.succeed({ runs: [] }),
          } as never,
          projects: {} as never,
        },
      );

    assert.isTrue(yield* isolated([]));
    assert.isFalse(yield* isolated([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reads other threads' folders, live sessions, and shells from the store", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-store-" }),
    );
    const now = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    let events = 0;
    const eventId = () => EventId.make(`event:restore-store:${events++}`);
    const addThread = (name: string, overrides: Partial<OrchestrationV2AppThread> = {}) => {
      const id = ThreadId.make(`restore-store-${name}`);
      return store
        .apply({
          id: eventId(),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId: ProjectId.make("restore-project"),
            title: name,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "test" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: path.join(parent, name),
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            ...overrides,
          },
        })
        .pipe(Effect.as(id));
    };
    const worktreePath = path.join(parent, "restored");
    const threadId = yield* addThread("restored");
    const otherId = yield* addThread("other");
    yield* addThread("archived", { archivedAt: now });
    yield* addThread("deleted", { worktreePath, deletedAt: now });
    yield* addThread("side-chat", {
      worktreePath,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
        sideChat: true,
      },
    });
    const { threads, peers } = yield* store.getRestoreIsolationThreads(threadId, worktreePath);
    assert.deepEqual(threads.map((thread) => thread.id).toSorted(), [
      "restore-store-archived",
      "restore-store-other",
      "restore-store-restored",
      "restore-store-side-chat",
    ]);
    assert.deepEqual(
      peers.map((peer) => peer.id),
      ["restore-store-side-chat"],
    );

    const isolated = isCheckpointRestoreIsolated(
      { id: threadId, worktreePath },
      { cwd: worktreePath },
      null,
      { fileSystem, path, projections: store, projects: {} as never },
    );
    const session = (
      status: OrchestrationV2ProviderSession["status"],
      supportsMultipleProviderThreadsPerSession: boolean,
    ) =>
      store.apply({
        id: eventId(),
        type: "provider-session.attached",
        threadId: otherId,
        driver,
        occurredAt: now,
        payload: {
          id: ProviderSessionId.make("restore-store-session"),
          driver,
          providerInstanceId: instanceId,
          status,
          cwd: path.join(worktreePath, "nested"),
          model: "test",
          capabilities: {
            ...CodexProviderCapabilitiesV2,
            sessions: {
              ...CodexProviderCapabilitiesV2.sessions,
              supportsMultipleProviderThreadsPerSession,
            },
          },
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    assert.isTrue(yield* isolated);
    yield* session("running", true);
    assert.isTrue(yield* isolated, "a shared session keeps another thread's opening folder");
    yield* session("error", false);
    assert.isFalse(yield* isolated, "an errored session can still write");
    yield* session("stopped", false);
    assert.isTrue(yield* isolated);

    yield* store.apply({
      id: eventId(),
      type: "checkpoint-scope.created",
      threadId: otherId,
      occurredAt: now,
      payload: {
        id: CheckpointScopeId.make("restore-store-scope"),
        threadId: otherId,
        runId: null,
        nodeId: NodeId.make("restore-store-node"),
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: worktreePath,
        createdAt: now,
      },
    });
    assert.isFalse(yield* isolated);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        ProjectionStore.layer.pipe(
          Layer.provide([SqlitePersistence.layerMemory, NodeCrypto.layerDigest]),
        ),
      ),
    ),
  ),
);

it.effect.each([
  { sideChat: "answering questions", running: false, toolItems: 0, isolated: true },
  { sideChat: "running", running: true, toolItems: 0, isolated: false },
  { sideChat: "after running tools", running: false, toolItems: 1, isolated: false },
] as const)(
  "a side chat $sideChat shares the parent's worktree: $isolated",
  ({ running, toolItems, isolated }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-v2-restore-side-chat-",
      });
      const parentId = ThreadId.make("restore-side-chat-parent");
      const sideChat = {
        id: ThreadId.make("restore-side-chat"),
        projectId: ProjectId.make("restore-project"),
        deletedAt: null,
        worktreePath,
        activeRunId: running ? "side-chat-run" : null,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "fork",
          rootThreadId: parentId,
          sideChat: true,
        },
      };
      const result = yield* isCheckpointRestoreIsolated(
        { id: parentId, worktreePath },
        { cwd: worktreePath },
        null,
        {
          fileSystem,
          path,
          projections: {
            ...isolationReads([sideChat]),
            getThreadRecords: () =>
              Effect.succeed({
                turnItems: Array.from({ length: toolItems }, () => ({ type: "command_execution" })),
              }),
            getCheckpointContext: () => Effect.succeed({ runs: [] }),
          } as never,
          projects: {} as never,
        },
      );
      assert.equal(result, isolated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "completed native child", isolated: true },
  { name: "interrupted native child", isolated: true },
  { name: "native child with failed task", isolated: false },
  { name: "cancelled child", isolated: true },
  { name: "interrupted child with running file change", isolated: false },
  { name: "native child with running tool", isolated: false },
  { name: "native child with provider background task", isolated: false },
  { name: "native child with parent background task", isolated: false },
  { name: "native child with another provider parent task", isolated: true },
  { name: "native child grandchild with root background task", isolated: false },
  { name: "missing task record", isolated: false },
  { name: "task belongs to another child", isolated: false },
  { name: "completed child with pending task", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "completed grandchild", isolated: true },
  { name: "unrelated child", isolated: false },
  { name: "running child", isolated: false },
  { name: "held queue", isolated: false },
  { name: "failed child", isolated: false },
  { name: "cyclic ancestry", isolated: false },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-child-" });
    const parentId = ThreadId.make("restore-parent");
    const childId = ThreadId.make("restore-child");
    const ancestorId = ThreadId.make("restore-ancestor");
    const child = {
      id: childId,
      projectId: ProjectId.make("restore-project"),
      deletedAt: null,
      worktreePath,
      activeRunId: name === "running child" ? "child-run" : null,
      activityRunStatus: null,
      latestRunId: name.includes("native child") ? null : "child-run",
      creationSource: name.includes("native child") ? "provider" : "user",
      forkedFrom: { type: "node", nodeId: "child-task" },
      status: name.includes("native child")
        ? "idle"
        : name === "running child"
          ? "running"
          : name === "failed child"
            ? "failed"
            : name === "interrupted child with running file change"
              ? "interrupted"
              : name === "cancelled child"
                ? "cancelled"
                : "completed",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      lineage: {
        parentThreadId:
          name === "completed grandchild" ||
          name === "native child grandchild with root background task" ||
          name === "grandchild through fork" ||
          name === "cyclic ancestry"
            ? ancestorId
            : name === "unrelated child"
              ? ThreadId.make("another-parent")
              : parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
    };
    const ancestor = {
      ...child,
      id: ancestorId,
      forkedFrom: { type: "node", nodeId: "ancestor-task" },
      lineage: {
        ...child.lineage,
        relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
        parentThreadId: name === "cyclic ancestry" ? childId : parentId,
      },
    };
    const children =
      name === "completed grandchild" ||
      name === "native child grandchild with root background task" ||
      name === "grandchild through fork" ||
      name === "cyclic ancestry"
        ? [child, ancestor]
        : [child];
    const projections = {
      ...isolationReads(children),
      getCheckpointContext: () =>
        Effect.succeed({
          runs: name === "held queue" ? [{ status: "queued" }] : [],
        }),
      getThreadRecords: (
        _threadId: unknown,
        _fields: readonly string[],
        filter: { subagentIds?: string[]; turnItemStatuses?: string[] } = {},
      ) =>
        Effect.succeed({
          providerThreads:
            _threadId === parentId &&
            (name.includes("parent") ||
              name === "native child grandchild with root background task") &&
            name.includes("native child")
              ? [
                  {
                    providerInstanceId:
                      name === "native child with another provider parent task"
                        ? "other-provider"
                        : "claude",
                    status: "idle",
                    pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
                  },
                ]
              : name === "native child with provider background task"
                ? [{ status: "idle", pendingBackgroundTasks: [{ taskId: "background" }] }]
                : [],
          turnItems:
            filter.turnItemStatuses === undefined
              ? []
              : name === "native child with running tool"
                ? [{ type: "command_execution", status: "running" }]
                : name === "interrupted child with running file change"
                  ? [{ type: "file_change", status: "running" }]
                  : [],
          subagents:
            name === "missing task record"
              ? []
              : [
                  {
                    id: filter.subagentIds?.[0],
                    providerInstanceId: "claude",
                    nativeTaskRef: { nativeId: "native-task" },
                    childThreadId:
                      name === "task belongs to another child"
                        ? "another-child"
                        : filter.subagentIds?.[0] === "ancestor-task"
                          ? ancestorId
                          : childId,
                    origin: name.includes("native child") ? "provider_native" : "app_owned",
                    status:
                      name === "completed child with pending task"
                        ? "running"
                        : name.startsWith("interrupted")
                          ? "interrupted"
                          : name === "cancelled child"
                            ? "cancelled"
                            : name === "native child with failed task"
                              ? "failed"
                              : "completed",
                  },
                ],
        }),
    };
    const result = yield* isCheckpointRestoreIsolated(
      { id: parentId, worktreePath },
      { cwd: worktreePath },
      null,
      { fileSystem, path, projections: projections as never, projects: {} as never },
    );
    assert.equal(result, isolated);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { obstacle: null },
  { obstacle: "out" },
  { obstacle: "cache" },
  { obstacle: "link" },
] as const)(
  "keeps ignored files when a file rewind recreates a worktree that lost its checkout, %s",
  ({ obstacle }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
      );
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      // The removal that stopped partway took `.git`; the ignored file is still there.
      yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "SECRET=1\n");
      // A submodule whose repository went with the worktree's own.
      yield* fs.makeDirectory(path.join(worktreePath, "library"));
      yield* fs.writeFileString(path.join(worktreePath, "library", ".git"), "gitdir: ../gone\n");
      yield* fs.writeFileString(path.join(worktreePath, "library", ".env"), "LIBRARY=1\n");
      yield* fs.makeDirectory(path.join(worktreePath, "out"));
      yield* fs.writeFileString(path.join(worktreePath, "out", "ignored.log"), "log\n");
      // A submodule the checkout has no folder for.
      const nested = path.join(worktreePath, "tools", "nested");
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.writeFileString(path.join(nested, ".git"), "gitdir: ../../../gone\n");
      yield* fs.writeFileString(path.join(nested, ".env"), "NESTED=1\n");
      yield* fs.writeFileString(path.join(worktreePath, "out", ".git"), "gitdir: ../gone\n");
      // A repository of its own, which comes along with its submodule's repository inside.
      const tool = path.join(worktreePath, "vendor", "tool");
      yield* fs.makeDirectory(path.join(tool, ".git", "modules", "sub"), { recursive: true });
      yield* fs.makeDirectory(path.join(tool, "sub"));
      yield* fs.writeFileString(path.join(tool, "sub", ".git"), "gitdir: ../.git/modules/sub\n");
      yield* fs.writeFileString(path.join(worktreePath, "cache"), "ignored\n");
      yield* fs.writeFileString(path.join(worktreePath, "link"), "ignored\n");
      const threadId = ThreadId.make("restore-leftover");
      const projectId = ProjectId.make("restore-project");
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const providerThread = {
        id: providerThreadId,
        providerSessionId: ProviderSessionId.make("restore-session"),
        providerInstanceId: instanceId,
        nativeThreadRef: { nativeId: "restore-native-thread" },
      };
      const projection = {
        thread: {
          id: threadId,
          projectId,
          worktreePath,
          branch: "feature",
          activeProviderThreadId: providerThreadId,
          modelSelection: { instanceId, model: "test" },
          deletedAt: null,
        },
        providerThread,
        providerSession: undefined,
        providerTurns: [],
        rootNodes: [],
        targetAttempt: undefined,
        rolledBackAttemptIds: [],
        staleCheckpoints: [],
        checkpoint: {
          id: checkpointId,
          scopeId,
          status: "ready",
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
        },
        scope: { id: scopeId, cwd: worktreePath },
        runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
      } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
      const layerTest = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
            ServerSettings.layerTest(),
            ThreadCommandExecutor.layer,
            IdAllocator.layer,
            layerNoTaskFolders,
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              createWorktree: (input: { path: string }) =>
                fs
                  .makeDirectory(input.path, { recursive: true })
                  .pipe(
                    Effect.andThen(
                      fs.writeFileString(path.join(input.path, ".git"), "gitdir: x\n"),
                    ),
                    Effect.andThen(fs.makeDirectory(path.join(input.path, "library"))),
                    Effect.andThen(
                      obstacle === "out"
                        ? fs.writeFileString(path.join(input.path, "out"), "tracked\n")
                        : obstacle === "cache"
                          ? fs.makeDirectory(path.join(input.path, "cache"))
                          : obstacle === "link"
                            ? fs.symlink("missing", path.join(input.path, "link"))
                            : Effect.void,
                    ),
                    Effect.orDie,
                    Effect.as({} as never),
                  ),
            } as never),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getCheckpointRollbackContext: () => Effect.succeed(projection),
              ...isolationReads([]),
            }),
            Layer.mock(CheckpointServiceV2)({
              discardRepositorySnapshots: () => Effect.void,
              // A real restore leaves ignored files alone.
              restore: () => Effect.void,
            }),
            Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
            Layer.mock(ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  rollbackThread: () => Effect.succeed({ providerThread }),
                } as never),
            }),
            Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
          ),
        ),
      );
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
        Effect.provide(layerTest),
      );
      yield* service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
      });
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
      const library = path.join(worktreePath, "library");
      assert.equal(yield* fs.readFileString(path.join(library, ".env")), "LIBRARY=1\n");
      assert.isFalse(yield* fs.exists(path.join(library, ".git")));
      assert.equal(yield* fs.readFileString(path.join(nested, ".env")), "NESTED=1\n");
      assert.isFalse(yield* fs.exists(path.join(nested, ".git")));
      assert.isTrue(yield* fs.exists(path.join(tool, "sub", ".git")));
      const siblings = yield* fs.readDirectory(path.dirname(worktreePath));
      const aside = siblings.filter((entry) => entry.startsWith(".t3-replaced-"));
      // What the checkout has no room for stays, untouched, in the set-aside folder.
      assert.lengthOf(aside, obstacle === "out" || obstacle === "cache" ? 1 : 0);
      const kept = (name: string) =>
        obstacle === name
          ? path.join(path.dirname(worktreePath), aside[0]!, "folder", name)
          : path.join(worktreePath, name);
      assert.equal(yield* fs.readFileString(path.join(kept("out"), "ignored.log")), "log\n");
      assert.equal(yield* fs.exists(path.join(kept("out"), ".git")), obstacle === "out");
      assert.equal(yield* fs.readFileString(kept("cache")), "ignored\n");
      // The checkout's own link stays, even one that leads nowhere.
      if (obstacle === "link") {
        assert.equal(yield* fs.readLink(path.join(worktreePath, "link")), "missing");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
