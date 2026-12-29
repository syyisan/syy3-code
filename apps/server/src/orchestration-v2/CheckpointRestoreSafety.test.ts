import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { worktreeSetAsideMessage } from "@t3tools/shared/worktreeSetAside";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import { isolationReads } from "./CheckpointRestoreSafety.testkit.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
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
  "kept-work",
  "nothing-to-discard",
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
      ...(owner === "kept-work" ? { rollbackKeptBackgroundWork: true } : {}),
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
      runsToRollback:
        owner === "kept-work" || owner === "nothing-to-discard"
          ? []
          : [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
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
            getThreadRecords: () => Effect.succeed({ runs: [], contextHandoffs: [] } as never),
            ...isolationReads([otherThread]),
            getLiveSessionCwds: () =>
              Effect.succeed(new Map(owner === "provider" ? [[otherId, [{ cwd: nested }]]] : [])),
          }),
          Layer.mock(CheckpointServiceV2)({
            checkRestorable: () => Effect.succeed(new Map()),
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
    const rejected = ["nested", "ancestor", "provider"].includes(owner);
    if (rejected) {
      const error = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.flip);
      assert.equal(error.reason, "shared-workspace");
      assert.equal(CheckpointRollbackService.rollbackFailureClientMessage(error), error.message);
      assert.deepEqual(calls, []);
      assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
    } else {
      yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
      assert.deepEqual(
        calls,
        owner === "nothing-to-discard"
          ? ["files"]
          : restoreFiles
            ? ["provider", "files"]
            : ["provider"],
      );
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

const failure = new CheckpointRestoreError({
  scopeId: CheckpointScopeId.make("restore-scope"),
  checkpointId: CheckpointId.make("restore-checkpoint"),
  cause: "refused",
});

/** A thread whose worktree folder lost its checkout, rewound with its files. */
const leftoverRewind = Effect.fn(function* (options: {
  /** Fills the folder the removal left; without it the folder is gone. */
  readonly leftover?: (
    worktreePath: string,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
  /** What the new checkout holds, written once `git worktree add` made its folder. */
  readonly checkout?: (
    worktreePath: string,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
  /** Paths the checkpoint has, which the restore writes itself. */
  readonly tracked?: ReadonlyArray<string>;
  /** The folder is on a volume where names that differ only in case are the same. */
  readonly ignoreCase?: boolean;
  readonly rollbackThread?: Effect.Effect<void, CheckpointRestoreError>;
  readonly restore?: (worktreePath: string) => Effect.Effect<void, CheckpointRestoreError>;
  /** What keeps the folder from being renamed, as on Windows for a process's working directory. */
  readonly heldBy?: "idle session" | "busy session" | "shared session" | "own task" | "terminal";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
  );
  const worktreesDir = path.join(parent, "worktrees");
  const worktreePath = path.join(worktreesDir, "repo", "feature");
  yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
  if (options.leftover !== undefined) {
    yield* fs.makeDirectory(worktreePath);
    yield* options.leftover(worktreePath);
  }
  const written: Array<OrchestrationV2DomainEvent> = [];
  const detached: Array<ThreadId> = [];
  const releases: Array<boolean> = [];
  let folderHeld = options.heldBy !== undefined;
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
      runId: "kept-run",
      ordinalWithinScope: 0,
      appRunOrdinal: null,
    },
    scope: { id: scopeId, cwd: worktreePath },
    runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
  } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
  const onDisk = (target: string): Effect.Effect<string, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const parent = path.dirname(target);
      if (options.ignoreCase !== true || parent === target) return target;
      const names = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed((): string[] => []));
      const name = path.basename(target);
      return names.includes(name)
        ? target
        : path.join(
            parent,
            names.find((entry) => entry.toLowerCase() === name.toLowerCase()) ?? name,
          );
    });
  const layerFiles = Layer.merge(
    NodeServices.layer,
    Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      lstat: (target) => Effect.flatMap(onDisk(target), fs.lstat),
      exists: (target) => Effect.flatMap(onDisk(target), fs.exists),
      rename: (from, to) =>
        Effect.suspend(() =>
          folderHeld && from === worktreePath
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  description: "EPERM: operation not permitted, rename",
                  pathOrDescriptor: from,
                }),
              )
            : fs.rename(from, to),
        ),
    }),
  );
  const layerTest = CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFiles,
        Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
        ServerSettings.layerTest(),
        ThreadCommandExecutor.layer,
        IdAllocator.layer,
        layerNoTaskFolders,
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          findSavedWorktreeHead: () => Effect.succeed(null),
          createWorktree: (input: { path: string }) =>
            fs
              .makeDirectory(input.path, { recursive: true })
              .pipe(
                Effect.andThen(fs.writeFileString(path.join(input.path, ".git"), "gitdir: x\n")),
                Effect.andThen(
                  (options.checkout?.(worktreePath) ?? Effect.void).pipe(
                    Effect.provide(NodeServices.layer),
                  ),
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
          getThreadRecords: () => Effect.succeed({ runs: [], contextHandoffs: [] } as never),
          getThreadShell: () =>
            Effect.succeed({
              activeRunId: null,
              pendingBackgroundTasks: options.heldBy === "own task" ? [{}] : [],
            } as never),
          ...isolationReads([]),
        }),
        Layer.mock(CheckpointServiceV2)({
          checkRestorable: () => Effect.succeed(new Map()),
          discardRepositorySnapshots: () => Effect.void,
          listCheckpointPaths: () => Effect.succeed(new Set(options.tracked)),
          // A real restore leaves ignored files alone.
          restore: () => options.restore?.(worktreePath) ?? Effect.void,
        }),
        Layer.mock(EventSinkV2)({
          write: ({ events }) =>
            Effect.sync(() => {
              written.push(...events);
              return [];
            }),
        }),
        Layer.mock(ProviderSessionManagerV2)({
          open: () =>
            Effect.succeed({
              rollbackThread: () =>
                (options.rollbackThread ?? Effect.void).pipe(Effect.as({ providerThread })),
            } as never),
          detach: () =>
            Effect.sync(() => {
              detached.push(threadId);
            }),
          isLive: () => Effect.succeed(options.heldBy !== undefined),
          otherWorkingThreads: () =>
            Effect.succeed(options.heldBy === "shared session" ? [ThreadId.make("other")] : []),
          releaseUnlessBusy: ({ keepIf }) =>
            Effect.gen(function* () {
              const released =
                options.heldBy !== "busy session" && !(yield* keepIf ?? Effect.succeed(false));
              releases.push(released);
              if (released && options.heldBy !== "terminal") folderHeld = false;
              return released;
            }),
        }),
        Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
      ),
    ),
  );
  const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
    Effect.provide(layerTest),
  );
  return {
    worktreePath,
    written,
    detached,
    releases,
    rewind: (requestId: string | null) =>
      service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
        ...(requestId === null ? {} : { requestId: CommandId.make(requestId) }),
      }),
    asides: fs
      .readDirectory(path.dirname(worktreePath))
      .pipe(
        Effect.map((names) =>
          names
            .filter((name) => name.startsWith(".t3-replaced-"))
            .map((name) => path.join(path.dirname(worktreePath), name)),
        ),
      ),
  };
});

const writeTree = Effect.fnUntraced(function* (root: string, files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, contents] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
    yield* fs.writeFileString(path.join(root, file), contents);
  }
});

const setAsideNotices = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    // On the turn that stays, or clients that have not loaded the first one drop it.
    event.type === "turn-item.updated" &&
    event.payload.type === "system_notice" &&
    event.payload.runId === "kept-run"
      ? [event.payload.message]
      : [],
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
      const { worktreePath, written, rewind, asides } = yield* leftoverRewind({
        // The removal that stopped partway took `.git`; the ignored files are still there.
        leftover: (folder) =>
          writeTree(folder, {
            ".env.local": "SECRET=1\n",
            "out/ignored.log": "log\n",
            cache: "ignored\n",
            link: "ignored\n",
            // A repository of its own, which comes along with its submodule's repository inside.
            "vendor/tool/.git/modules/sub/HEAD": "ref: refs/heads/main\n",
            "vendor/tool/sub/.git": "gitdir: ../.git/modules/sub\n",
          }),
        tracked: ["link"],
        checkout: (folder) =>
          obstacle === "out"
            ? fs.writeFileString(path.join(folder, "out"), "tracked\n")
            : obstacle === "cache"
              ? fs.makeDirectory(path.join(folder, "cache"))
              : obstacle === "link"
                ? fs.symlink("missing", path.join(folder, "link"))
                : Effect.void,
      });
      yield* rewind("request");
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
      assert.isTrue(yield* fs.exists(path.join(worktreePath, "vendor", "tool", "sub", ".git")));
      const aside = yield* asides;
      // What the checkout has no room for stays, untouched, in the set-aside folder.
      assert.lengthOf(aside, obstacle === "out" || obstacle === "cache" ? 1 : 0);
      assert.deepEqual(setAsideNotices(written), aside.map(worktreeSetAsideMessage));
      const kept = (name: string) =>
        obstacle === name ? path.join(aside[0]!, "folder", name) : path.join(worktreePath, name);
      assert.equal(yield* fs.readFileString(path.join(kept("out"), "ignored.log")), "log\n");
      assert.equal(yield* fs.readFileString(kept("cache")), "ignored\n");
      // The checkout's own link stays, even one that leads nowhere.
      if (obstacle === "link") {
        assert.equal(yield* fs.readLink(path.join(worktreePath, "link")), "missing");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// regression: Windows refuses to rename a folder that is a process's working directory.
it.live("stops the thread's idle provider when it holds the folder being replaced", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, releases, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { ".env": "SECRET=1\n" }),
      heldBy: "idle session",
    });
    yield* rewind("request");
    assert.deepEqual(releases, [true]);
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "SECRET=1\n");
    assert.deepEqual(yield* asides, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  { heldBy: "busy session", released: [false] },
  { heldBy: "own task", released: [false] },
  // Another thread works on the shared provider process, so it is not even asked to stop.
  { heldBy: "shared session", released: [] },
  { heldBy: "terminal", released: [true] },
] as const)("says the folder is in use when a rewind cannot free it from a $heldBy", (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, written, releases, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { ".env": "SECRET=1\n" }),
      heldBy: input.heldBy,
    });
    const error = yield* Effect.flip(rewind("request"));
    assert.include(
      CheckpointRollbackService.rollbackFailureClientMessage(error),
      "still using this worktree's folder",
    );
    assert.deepEqual(releases, [...input.released]);
    assert.deepEqual(yield* fs.readDirectory(worktreePath), [".env"]);
    assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "SECRET=1\n");
    assert.deepEqual(yield* asides, []);
    assert.deepEqual(written, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("puts the old folder back when the provider cannot rewind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, written, detached, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { ".env": "SECRET=1\n", "src/a.txt": "my edit\n" }),
      checkout: (folder) => writeTree(folder, { "src/a.txt": "committed\n" }),
      rollbackThread: Effect.fail(failure),
    });
    yield* Effect.flip(rewind("request"));
    assert.deepEqual((yield* fs.readDirectory(worktreePath)).toSorted(), [".env", "src"]);
    assert.equal(yield* fs.readFileString(path.join(worktreePath, "src", "a.txt")), "my edit\n");
    assert.deepEqual(yield* asides, []);
    assert.deepEqual(written, []);
    // The session was opened in the checkout that is now gone.
    assert.lengthOf(detached, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps edits set aside when the file restore fails, and says where they are", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let failing = true;
    const { worktreePath, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { ".env": "SECRET=1\n", "a.txt": "my edit\n" }),
      checkout: (folder) => writeTree(folder, { "a.txt": "committed\n" }),
      tracked: ["a.txt"],
      restore: () => Effect.suspend(() => (failing ? Effect.fail(failure) : Effect.void)),
    });
    const error = yield* Effect.flip(rewind("request"));
    const [aside] = yield* asides;
    assert.equal(yield* fs.readFileString(path.join(aside!, "folder", "a.txt")), "my edit\n");
    assert.include(CheckpointRollbackService.rollbackFailureClientMessage(error), aside!);
    // The next attempt finishes the interrupted one.
    failing = false;
    yield* rewind("request");
    assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "SECRET=1\n");
    assert.deepEqual(yield* asides, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("picks up only the folder this worktree's stopped rewind set aside", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The server stops between setting the folder aside and putting its files back.
    const { worktreePath, written, rewind } = yield* leftoverRewind({});
    const sibling = (name: string) => path.join(path.dirname(worktreePath), name);
    const marker = "rewind-in-progress";
    yield* writeTree(sibling(".t3-replaced-stopped"), {
      [marker]: `request\n${worktreePath}`,
      "folder/.env": "SECRET=1\n",
    });
    // Stopped before the folder moved, so there is nothing in it to lose.
    yield* writeTree(sibling(".t3-replaced-empty"), { [marker]: `request\n${worktreePath}` });
    yield* writeTree(sibling(".t3-replaced-other"), {
      [marker]: `request\n${sibling("other")}`,
      "folder/.env": "OTHER=1\n",
    });
    // An earlier rewind that failed for good and told the user where its files are.
    yield* writeTree(sibling(".t3-replaced-earlier"), {
      [marker]: `earlier-request\n${worktreePath}`,
      "folder/edited.txt": "my edit\n",
    });
    yield* writeTree(sibling(".t3-replaced-unknown"), { "folder/.env": "UNKNOWN=1\n" });
    yield* writeTree(sibling(".t3-replaced-users"), {
      [marker]: `request\n${worktreePath}`,
      "notes.txt": "x",
    });
    yield* rewind("request");
    assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "SECRET=1\n");
    assert.deepEqual((yield* fs.readDirectory(path.dirname(worktreePath))).toSorted(), [
      ".t3-replaced-earlier",
      ".t3-replaced-other",
      ".t3-replaced-unknown",
      ".t3-replaced-users",
      "feature",
    ]);
    const earlier = sibling(".t3-replaced-earlier");
    assert.isTrue(yield* fs.exists(path.join(earlier, "folder", "edited.txt")));
    assert.deepEqual(setAsideNotices(written), [worktreeSetAsideMessage(earlier)]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([{ populated: false }, { populated: true }])(
  "leaves a submodule that lost its repository out of the new checkout, %o",
  ({ populated }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { worktreePath, written, rewind, asides } = yield* leftoverRewind({
        leftover: (folder) =>
          writeTree(folder, {
            ".env": "SECRET=1\n",
            "library/.git": "gitdir: ../gone\n",
            "library/old.txt": "removed since\n",
            "library/tracked.txt": "my edit\n",
            // A submodule the checkout has no folder for, beside a file to bring along.
            "tools/nested/.git": "gitdir: ../../gone\n",
            "tools/nested/tracked.txt": "my edit\n",
            "tools/ignored.log": "log\n",
            // Never checked out, so there is nothing to keep.
            "empty/.git": "gitdir: ../gone\n",
          }),
        checkout: (folder) =>
          populated
            ? writeTree(folder, {
                "library/.git": "gitdir: x\n",
                "library/tracked.txt": "committed\n",
              })
            : fs.makeDirectory(path.join(folder, "library")),
      });
      yield* rewind("request");
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(worktreePath, "library"))).toSorted(),
        populated ? [".git", "tracked.txt"] : [],
      );
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "SECRET=1\n");
      assert.deepEqual(yield* fs.readDirectory(path.join(worktreePath, "tools")), ["ignored.log"]);
      const aside = yield* asides;
      assert.lengthOf(aside, 1);
      assert.deepEqual(setAsideNotices(written), aside.map(worktreeSetAsideMessage));
      for (const file of ["library/tracked.txt", "tools/nested/tracked.txt"]) {
        assert.equal(yield* fs.readFileString(path.join(aside[0]!, "folder", file)), "my edit\n");
      }
      // A finished rewind's leftovers are the user's to sort out; the next one leaves them alone.
      written.length = 0;
      yield* rewind("later-request");
      assert.deepEqual(yield* asides, aside);
      assert.deepEqual(setAsideNotices(written), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    label: "an ignored file whose name differs only in case",
    ignoreCase: true,
    leftover: { "config.local": "SECRET=1\n" },
    checkout: { "Config.local": "committed\n" },
    kept: ["config.local"],
  },
  {
    label: "an ignored file a checkout hook wrote its own version of",
    leftover: { ".env": "SECRET=1\n" },
    checkout: { ".env": "SECRET=\n" },
    kept: [".env"],
  },
  {
    label: "a repository of its own where the checkout has files",
    leftover: { "sub/.git/HEAD": "ref: refs/heads/main\n", "sub/a.txt": "my edit\n" },
    checkout: { "sub/a.txt": "committed\n" },
    kept: ["sub/.git/HEAD", "sub/a.txt"],
  },
  {
    label: "a repository of its own where the checkout has a file",
    leftover: {
      "other/.git/HEAD": "ref: refs/heads/main\n",
      "other/a.txt": "my edit\n",
      ".env": "KEY=1\n",
    },
    checkout: { other: "committed\n" },
    kept: ["other/.git/HEAD", "other/a.txt"],
    moved: [".env"],
  },
  {
    label: "a repository of its own where the checkpoint has files",
    leftover: { "sub/.git/HEAD": "ref: refs/heads/main\n", "sub/a.txt": "my edit\n" },
    checkout: {},
    kept: ["sub/.git/HEAD", "sub/a.txt"],
  },
  {
    label: "nothing the checkpoint or the branch has",
    leftover: { "sub/a.txt": "my edit\n", "since.txt": "committed\n" },
    checkout: { "sub/a.txt": "committed\n", "since.txt": "committed\n" },
    kept: [],
  },
] as const)("keeps set aside $label", ({ leftover, checkout, kept, moved = [], ...options }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, written, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, leftover),
      checkout: (folder) => writeTree(folder, checkout),
      tracked: ["Config.local", "sub/a.txt"],
      ...options,
    });
    yield* rewind("request");
    const aside = yield* asides;
    assert.lengthOf(aside, kept.length === 0 ? 0 : 1);
    assert.deepEqual(setAsideNotices(written), aside.map(worktreeSetAsideMessage));
    for (const file of moved) assert.isTrue(yield* fs.exists(path.join(worktreePath, file)));
    for (const file of kept) {
      assert.equal(
        yield* fs.readFileString(path.join(aside[0]!, "folder", file)),
        (leftover as Record<string, string>)[file],
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not take a rewind without a request id for the stopped one's rerun", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, written, rewind } = yield* leftoverRewind({ tracked: ["edited.txt"] });
    const stopped = path.join(path.dirname(worktreePath), ".t3-replaced-stopped");
    yield* writeTree(stopped, {
      "rewind-in-progress": `\n${worktreePath}`,
      "folder/edited.txt": "my edit\n",
    });
    yield* rewind(null);
    assert.isTrue(yield* fs.exists(path.join(stopped, "folder", "edited.txt")));
    assert.deepEqual(setAsideNotices(written), [worktreeSetAsideMessage(stopped)]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("loses neither version when two folders were set aside", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreePath, written, rewind } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { ".env": "NEWER=1\n" }),
    });
    const older = path.join(path.dirname(worktreePath), ".t3-replaced-older");
    yield* writeTree(older, {
      "rewind-in-progress": `request\n${worktreePath}`,
      "folder/.env": "OLDER=1\n",
      "folder/only-older.log": "log\n",
    });
    yield* rewind("request");
    assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env")), "NEWER=1\n");
    assert.equal(yield* fs.readFileString(path.join(worktreePath, "only-older.log")), "log\n");
    assert.equal(yield* fs.readFileString(path.join(older, "folder", ".env")), "OLDER=1\n");
    assert.deepEqual(setAsideNotices(written), [worktreeSetAsideMessage(older)]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not put a kept file in the way of the restore when a failed one is rerun", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let failing = true;
    const { worktreePath, rewind, asides } = yield* leftoverRewind({
      leftover: (folder) => writeTree(folder, { "since.txt": "my edit\n" }),
      checkout: (folder) => writeTree(folder, { "since.txt": "committed\n" }),
      restore: (folder) =>
        fs
          .remove(path.join(folder, "since.txt"), { force: true })
          .pipe(
            Effect.orDie,
            Effect.andThen(Effect.suspend(() => (failing ? Effect.fail(failure) : Effect.void))),
          ),
    });
    yield* Effect.flip(rewind("request"));
    failing = false;
    yield* rewind("request");
    assert.isFalse(yield* fs.exists(path.join(worktreePath, "since.txt")));
    const [aside] = yield* asides;
    assert.equal(yield* fs.readFileString(path.join(aside!, "folder", "since.txt")), "my edit\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
