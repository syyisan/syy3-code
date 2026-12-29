import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  VcsProcessExitError,
  CheckpointRef,
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointRefs from "../checkpointing/CheckpointRefs.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { copyEmptyRepository, fixtureGit } from "../vcs/testing/gitFixtures.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRefsTestkit from "./testkit/CheckpointRefsTestkit.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:task-folder-rewind");
const providerThreadId = ProviderThreadId.make("provider-thread:task-folder-rewind");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const branch = "feature/rewind";

interface Options {
  /** The project folder is a repository, so the task folder checks it out; otherwise it is linked. */
  readonly projectIsRepository: boolean;
  /** The worktrees directory is reached through a symlink. */
  readonly symlinkedWorktrees?: boolean;
  /** The thread works in a plain worktree of the project, with `child` as a submodule. */
  readonly submodule?: true | "nested";
}

/** What the test supplies before the layer is built; the last commit's events land in `committed`. */
interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
  conversationRewinds: number;
  rejectCandidateListing?: boolean;
  beforeProviderRewind?: Effect.Effect<void>;
}

const layerFor = (state: State, options: Options) => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const base = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-worktrees-" }),
      );
      const real = path.join(base, "real");
      yield* fileSystem.makeDirectory(real);
      if (options.symlinkedWorktrees !== true) return { ...config, worktreesDir: real };
      yield* fileSystem.symlink(real, path.join(base, "linked"));
      return { ...config, worktreesDir: path.join(base, "linked") };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rewind-" })),
    Layer.provide(layerNode),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedNone,
  });
  const layerProcess = Layer.effect(
    VcsProcess.VcsProcess,
    Effect.gen(function* () {
      const process = yield* VcsProcess.VcsProcess;
      return VcsProcess.VcsProcess.of({
        ...process,
        run: (input) =>
          state.rejectCandidateListing === true &&
          input.args.includes("ls-files") &&
          input.args.includes("--others")
            ? Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "cannot list rewind candidates",
                }),
              )
            : process.run(input),
      });
    }),
  ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(layerNode));
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerProcess))),
    Layer.provide(layerNode),
  );
  const layerCheckpoints = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        CheckpointRefsTestkit.layerCheckpointRefs().pipe(Layer.provide(layerProjections)),
        layerNode,
        layerCheckpointStore,
        WorkspaceFolders.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjects, layerTaskFolders, layerNode)),
        ),
      ),
    ),
  );
  const { committed } = state;
  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const record = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        Effect.forEach(events, (event) => store.apply(event), { discard: true }).pipe(
          Effect.andThen(Effect.sync(() => committed.splice(0, committed.length, ...events))),
          Effect.orDie,
        );
      type Written = { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> };
      return {
        commitCommand: (input: Written) =>
          record(input.events).pipe(Effect.as({ committed: true })),
        write: (input: Written) => record(input.events).pipe(Effect.as([])),
      } as never;
    }),
  ).pipe(Layer.provide(layerProjections));
  const layerWorkflow = Layer.unwrap(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      return Layer.mock(GitWorkflow.GitWorkflowService)({
        createWorktree: git.createWorktree,
        pruneWorktrees: git.pruneWorktrees,
        findSavedWorktreeHead: git.findSavedWorktreeHead,
        forgetWorktreeHead: git.forgetWorktreeHead,
      });
    }),
  ).pipe(Layer.provide(layerGit));
  const layerDiffs = CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(
          ProjectionStore.ProjectionStoreV2,
          ({ getCheckpointContext }) => ({ getCheckpointContext }) as never,
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(layerProjections, layerCheckpointStore, layerNode)),
  );
  return Layer.mergeAll(
    layerGit,
    layerDiffs,
    layerTaskFolders,
    layerProjections,
    layerCheckpoints,
    IdAllocator.layer,
    CheckpointCaptureService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerCheckpoints,
          layerEventSink,
          IdAllocator.layer,
          layerProjections,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
    CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerCheckpoints,
          layerEventSink,
          layerWorkflow,
          IdAllocator.layer,
          layerProjections,
          layerProjects,
          layerTaskFolders,
          layerConfig,
          layerNode,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            open: () =>
              Effect.succeed({
                rollbackThread: (input: { readonly providerThread: unknown }) =>
                  (state.beforeProviderRewind ?? Effect.void).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        state.conversationRewinds += 1;
                        return { providerThread: input.providerThread };
                      }),
                    ),
                  ),
              } as never),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ),
      ),
    ),
  );
};

/**
 * A worktree thread of a project tracking the `api` and `web` repositories, on real Git. `api`
 * sits inside the project folder and `web` beside it.
 */
const taskFolderThread = Effect.fn(function* (state: State, options: Options) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
  const rollbacks = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { committed } = state;
  const now = yield* DateTime.now;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    fixtureGit(git, "rewind-test")(cwd, args).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const repository = Effect.fnUntraced(function* (folder: string) {
    yield* write(path.join(folder, "README.md"), "start\n");
    copyEmptyRepository(folder);
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
  });
  const shop = path.join(tmp, "shop");
  yield* write(path.join(shop, "AGENTS.md"), "rules\n");
  if (options.projectIsRepository) yield* repository(shop);
  yield* repository(path.join(shop, "api"));
  yield* repository(path.join(tmp, "web"));
  state.workspaceRoot = shop;
  state.trackedFolders = [
    { path: path.join(shop, "api"), name: "api" },
    { path: path.join(tmp, "web"), name: "web" },
  ];
  const plan = yield* taskFolders.plan({ projectId });
  // On the live clock a new worktree swaps in a refreshed index a second later, briefly holding
  // index.lock; a rewind landing then fails. The test clock keeps that refresh in the foreground.
  const { taskFolder } = yield* taskFolders
    .create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    })
    .pipe(Effect.provide(TestClock.layer()));
  let worktreePath = taskFolder.projectPath;
  if (options.submodule) {
    const allowFile = ["-c", "protocol.file.allow=always"];
    const library = path.join(tmp, "library");
    yield* repository(library);
    if (options.submodule === "nested") {
      const nested = path.join(tmp, "nested");
      yield* repository(nested);
      yield* run(library, ...allowFile, "submodule", "add", nested, "inner path");
      yield* run(library, "commit", "-m", "add nested submodule");
    }
    yield* run(shop, ...allowFile, "submodule", "add", library, "child");
    yield* run(shop, "commit", "-m", "add child");
    worktreePath = path.join(tmp, "worktree");
    yield* run(shop, "worktree", "add", "-b", "feature/submodule", worktreePath);
    yield* run(worktreePath, ...allowFile, "submodule", "update", "--init", "--recursive");
  }
  const folders = {
    shop: worktreePath,
    api: path.join(worktreePath, "api"),
    web: path.join(taskFolder.root, "web"),
  };

  const rootScope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:rewind:1"),
    rootNodeId: NodeId.make("node:rewind:1"),
    providerThreadId,
    cwd: worktreePath,
    createdAt: now,
  });
  let sequence = 0;
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: EventInput) =>
    store
      .apply({
        ...event,
        id: EventId.make(`event:rewind:${sequence++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)
      .pipe(Effect.orDie);
  yield* apply({
    type: "thread.created",
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId,
      title: "Rewind",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* apply({
    type: "provider-thread.updated",
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("provider-session:rewind"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* apply({ type: "checkpoint-scope.created", payload: rootScope });

  /** One turn: baseline, the turn's edits, then the capture. Returns the files each folder recorded. */
  const turn = Effect.fnUntraced(function* (ordinal: number, edits: Effect.Effect<void>) {
    const key = String(ordinal);
    const runId = RunId.make(`run:rewind:${key}`);
    const nodeId = NodeId.make(`node:rewind:${key}`);
    const attemptId = RunAttemptId.make(`attempt:rewind:${key}`);
    const turnId = ProviderTurnId.make(`turn:rewind:${key}`);
    yield* apply({
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:rewind:${key}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "waiting",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* apply({
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: "waiting",
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: rootScope.id,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "run-attempt.created",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `native-turn:${key}`, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* checkpoints
      .captureBaseline({
        scope: rootScope,
        ordinalWithinScope: ordinal - 1,
        thread: { projectId, worktreePath },
      })
      .pipe(Effect.orDie);
    yield* edits;
    yield* capture.execute({ threadId, runId, scopeId: rootScope.id }).pipe(Effect.orDie);
    const scopes = yield* recordedScopes;
    return Object.fromEntries(
      committed.flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId !== null
          ? [
              [
                scopes.get(event.payload.scopeId) ?? "shop",
                event.payload.files.map((file) => file.path),
              ],
            ]
          : [],
      ),
    );
  });
  const records = store
    .getThreadRecords(threadId, ["runs", "checkpoints", "checkpointScopes"])
    .pipe(Effect.orDie);
  const recordedScopes = records.pipe(
    Effect.map(
      ({ checkpointScopes }) =>
        new Map(
          checkpointScopes.flatMap((scope) =>
            scope.label === undefined ? [] : [[scope.id, scope.label] as const],
          ),
        ),
    ),
  );
  /** Rewinds to the end of run `ordinal`, restoring files. */
  const rewind = Effect.fnUntraced(function* (ordinal: number, requestId?: CommandId) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      ...(requestId === undefined ? {} : { requestId }),
    });
  });
  /** Run statuses by ordinal, and each folder's checkpoint statuses by ordinal. */
  const recorded = Effect.gen(function* () {
    const { runs, checkpoints: all } = yield* records;
    const scopes = yield* recordedScopes;
    const statuses: Record<string, Record<number, string>> = {};
    for (const checkpoint of all) {
      (statuses[scopes.get(checkpoint.scopeId) ?? "shop"] ??= {})[checkpoint.ordinalWithinScope] =
        checkpoint.status;
    }
    return {
      runs: runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.status),
      checkpoints: statuses,
    };
  });
  return {
    path,
    fileSystem,
    run,
    write,
    read,
    folders,
    taskFolder,
    turn,
    rewind,
    recorded,
    records,
    apply,
    state,
    conversationRewinds: () => state.conversationRewinds,
  };
});

const withThread = <A, E>(
  options: Options,
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = {
    workspaceRoot: "/unset",
    trackedFolders: [],
    thread: null,
    committed: [],
    conversationRewinds: 0,
  };
  return taskFolderThread(state, options).pipe(
    Effect.flatMap(test),
    Effect.provide(layerFor(state, options)),
    Effect.scoped,
  );
};

it.live.each([{ symlinkedWorktrees: false }, { symlinkedWorktrees: true }])(
  "rewinds the project folder and every repository a discarded turn changed, symlinked worktrees directory=$symlinkedWorktrees",
  ({ symlinkedWorktrees }) =>
    withThread({ projectIsRepository: true, symlinkedWorktrees }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const file = (folder: keyof typeof folders, name = "a.txt") =>
          path.join(folders[folder], name);
        yield* thread.turn(
          1,
          Effect.all([write(file("shop"), "1"), write(file("api"), "1"), write(file("web"), "1")]),
        );
        yield* thread.turn(2, Effect.all([write(file("shop"), "2"), write(file("api"), "2")]));
        yield* thread.turn(
          3,
          Effect.all([
            write(file("shop", "new.txt"), "3"),
            write(file("api", "new.txt"), "3"),
            write(file("web"), "3"),
          ]),
        );

        yield* thread.rewind(1);

        assert.deepEqual(
          yield* Effect.all([
            read(file("shop")),
            read(file("shop", "new.txt")),
            read(file("api")),
            read(file("api", "new.txt")),
            read(file("web")),
          ]),
          ["1", null, "1", null, "1"],
        );
        // The project folder's restore left the worktree inside it checked out.
        assert.equal(yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"), branch);
        const recorded = yield* thread.recorded;
        assert.deepEqual(recorded.runs, ["completed", "rolled_back", "rolled_back"]);
        assert.deepEqual(recorded.checkpoints, {
          shop: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
          api: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
          web: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        });

        // The next turn starts from what the rewind restored, in every folder.
        assert.deepEqual(yield* thread.turn(4, write(file("api"), "again")), {
          shop: [],
          api: ["a.txt"],
        });
      }),
    ),
);

it.live("rewinds a linked project folder's repositories to how each was before the turn", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      // The first turn to change web: it has no checkpoint at the turn the rewind goes back to.
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      assert.deepEqual((yield* thread.recorded).checkpoints, {
        shop: { 0: "missing", 1: "missing", 2: "missing", 3: "missing" },
        api: { 0: "ready", 1: "ready", 2: "ready" },
        web: { 2: "ready", 3: "ready" },
      });

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
          read(path.join(folders.web, "README.md")),
          read(path.join(folders.shop, "AGENTS.md")),
        ]),
        ["1", null, "start\n", "rules\n"],
      );
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "rolled_back", "rolled_back"]);
      // A turn that changes only web lists web's file alone, against what the rewind left.
      assert.deepEqual(yield* thread.turn(4, write(path.join(folders.web, "b.txt"), "again")), {
        shop: [],
        web: ["b.txt"],
      });
    }),
  ),
);

it.live.each([
  { label: "whose baseline is lost", runSnapshot: "ready" },
  { label: "whose baseline is lost and whose run snapshot failed", runSnapshot: "error" },
] as const)("names the repositories a rewind could not restore: one $label", ({ runSnapshot }) =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      // web's only record of how it was before turn 3 is lost.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId === null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: baseline.nodeId,
        payload: { ...baseline, status: "missing" },
      });
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: runSnapshot },
      });
      const requestId = CommandId.make("command:rewind:unrestored");
      // A guest's steer the discarded turn never read, so the rewind also updates the guest's link.
      const shareId = GuestShareId.make("share:rewind");
      const guestMessageId = GuestMessageId.make("guest-message:rewind");
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      yield* thread.apply({
        type: "thread.guest-share-updated",
        payload: {
          ...(yield* store.getThread(threadId)),
          guestShare: {
            id: shareId,
            host: "env.t3.test",
            createdAt: at,
            expiresAt: at,
            guestName: "Sam",
            messages: [{ id: guestMessageId, text: "hello", status: "sent", submittedAt: at }],
          },
        },
      });
      const steerRunId = RunId.make("run:rewind:steer");
      const messageId = MessageId.make("message:rewind:steer");
      yield* thread.apply({
        type: "run.created",
        payload: {
          id: steerRunId,
          threadId,
          ordinal: 4,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          steerFollowUpOfRunId: RunId.make("run:rewind:3"),
          queuePosition: 1,
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* thread.apply({
        type: "message.updated",
        payload: {
          id: messageId,
          createdBy: "user",
          creationSource: "web",
          threadId,
          runId: steerRunId,
          nodeId: null,
          role: "user",
          text: "hello",
          context: {
            version: 1,
            records: [],
            guest: { guestMessageId, name: "Sam", text: "hello", shareId },
          },
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* thread.rewind(1, requestId);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "3"],
      );
      const rewound = yield* store.getThread(threadId);
      assert.deepEqual(rewound.rollbackUnrestored, { requestId, repositories: ["web"] });
      assert.deepEqual(
        rewound.guestShare?.messages.map((message) => message.status),
        ["dismissed"],
      );
    }),
  ),
);

it.live("refuses to restore files when a linked project folder has no repository to restore", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      yield* thread.turn(1, Effect.void);
      yield* thread.turn(2, Effect.void);

      const refused = yield* thread.rewind(1).pipe(Effect.flip);

      assert.equal(refused.reason, "rollback-target-invalid");
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
    }),
  ),
);

it.live("refuses a project folder whose own snapshot is missing, before anything changes", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      const target = (yield* thread.records).checkpoints.find(
        (checkpoint) => checkpoint.appRunOrdinal === 1,
      )!;
      const untouched = Effect.gen(function* () {
        assert.equal(yield* read(path.join(folders.api, "a.txt")), "2");
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
        assert.equal(thread.conversationRewinds(), 0);
      });

      // Recorded as present, but the snapshot itself is gone.
      yield* thread.run(folders.shop, "update-ref", "-d", target.ref);
      assert.equal((yield* thread.rewind(1).pipe(Effect.flip)).reason, "unexpected-failure");
      yield* untouched;

      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: target.nodeId,
        payload: { ...target, status: "missing" },
      });
      assert.equal((yield* thread.rewind(1).pipe(Effect.flip)).reason, "rollback-target-invalid");
      yield* untouched;
    }),
  ),
);

it.live("refuses a snapshot another home replaced, before the conversation is rewound", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, run } = thread;
      const names = yield* CheckpointRefs.CheckpointRefs.pipe(
        Effect.provide(CheckpointRefsTestkit.layerCheckpointRefs()),
      );
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const api = checkpointScopes.find(({ cwd }) => cwd === folders.api)!;
      const target = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === api.id && checkpoint.ordinalWithinScope === 1,
      )!;
      // Recorded long ago under a name both homes use, which now names a snapshot from today.
      const ref = CheckpointRef.make(`${yield* names.legacyScopePrefix(api.id)}/ordinal/1`);
      yield* run(folders.api, "update-ref", ref, target.ref);
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: target.nodeId,
        payload: {
          ...target,
          ref,
          capturedAt: DateTime.subtract(target.capturedAt, { days: 3 }),
        },
      });

      const error = yield* thread.rewind(1).pipe(Effect.flip);
      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(error),
        "replaced by another T3 Code or syy3code installation",
      );
      assert.equal(yield* read(path.join(folders.api, "a.txt")), "2");
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
      assert.equal(thread.conversationRewinds(), 0);
    }),
  ),
);

it.live("says what stands in a worktree's place when a rewind refuses to restore over it", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, write, run } = thread;
      yield* thread.turn(1, write(path.join(folders.web, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      yield* fileSystem.rename(folders.web, `${folders.web}-away`);
      yield* fileSystem.makeDirectory(folders.web);
      yield* run(folders.web, "init", "-b", "main");

      const refused = yield* thread.rewind(1).pipe(Effect.flip);

      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(refused),
        "Move it away to restore the thread's worktree.",
      );
    }),
  ),
);

it.live("refuses to recreate a repository's worktree moved to a drive that is away", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, write, read, run, taskFolder } = thread;
      yield* thread.turn(1, write(path.join(folders.web, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      const web = taskFolder.repositories.find(({ worktreePath }) => worktreePath === folders.web)!;
      const drive = path.join(path.dirname(web.repositoryPath), "drive");
      const moved = path.join(drive, "moved");
      yield* fileSystem.makeDirectory(drive);
      yield* run(web.repositoryPath, "worktree", "move", folders.web, moved);
      yield* run(moved, "add", "a.txt");
      yield* fileSystem.rename(drive, `${drive}-away`);

      const refused = yield* thread.rewind(1).pipe(Effect.flip);

      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(refused),
        "reconnect the drive",
      );
      assert.equal(thread.conversationRewinds(), 0);
      yield* fileSystem.rename(`${drive}-away`, drive);
      assert.equal(yield* run(moved, "status", "--porcelain"), "A  a.txt");
      assert.equal(yield* read(path.join(moved, "a.txt")), "2");
    }),
  ),
);

it.live("stops before rewinding the provider when a task folder index is locked", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder } = thread;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), contents),
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // The lock is in a tracked repository, beyond the project checkout.
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const lock = path.resolve(
        last,
        yield* thread.run(last, "rev-parse", "--git-path", "index.lock"),
      );
      yield* write(lock, "");

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.equal(failed.reason, "unexpected-failure");
      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(failed),
        "Git's index is locked",
      );
      assert.equal(thread.conversationRewinds(), 0);
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "completed"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "ready" });
    }),
  ),
);

it.live(
  "leaves files, staging and conversation alone when rewind candidates cannot be listed",
  () =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read, run } = thread;
        const tracked = path.join(folders.web, "tracked.txt");
        const loose = path.join(folders.web, "loose.txt");
        yield* thread.turn(1, write(tracked, "before"));
        yield* thread.turn(2, write(tracked, "after"));
        yield* write(loose, "keep");
        yield* run(folders.web, "add", "tracked.txt");
        const staged = yield* run(folders.web, "ls-files", "--stage");

        thread.state.rejectCandidateListing = true;
        const result = yield* Effect.result(thread.rewind(1));
        assert.strictEqual(thread.conversationRewinds(), 0);
        assert.strictEqual(result._tag, "Failure");
        assert.strictEqual(yield* run(folders.web, "ls-files", "--stage"), staged);
        assert.strictEqual(yield* read(tracked), "after");
        assert.strictEqual(yield* read(loose), "keep");
      }),
    ),
);

it.live.each(["remove rule", "force add", "restore rule", "fail recheck"] as const)(
  "rechecks the files after the provider rewind (%s)",
  (change) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read, run } = thread;
        const cwd = folders.web;
        const tracked = path.join(cwd, "README.md");
        const local = path.join(cwd, "private.local");
        const rules = path.resolve(cwd, yield* run(cwd, "rev-parse", "--git-path", "info/exclude"));
        yield* write(rules, "*.local\n");
        yield* write(local, "only copy");
        yield* thread.turn(1, write(tracked, "before"));
        yield* thread.turn(2, write(tracked, "after"));
        if (change === "restore rule") {
          yield* write(rules, "");
          yield* write(path.join(cwd, "added.txt"), "keep too");
        }
        yield* run(cwd, "add", "README.md");
        const index = yield* run(cwd, "ls-files", "--stage");
        thread.state.beforeProviderRewind = Effect.gen(function* () {
          if (change === "remove rule") yield* write(rules, "");
          if (change === "force add") yield* run(cwd, "add", "-f", "private.local");
          if (change === "restore rule") yield* write(rules, "*.local\n");
          if (change === "fail recheck") thread.state.rejectCandidateListing = true;
        });

        const result = yield* Effect.result(thread.rewind(1, CommandId.make("rewind:recheck")));
        assert.strictEqual(thread.conversationRewinds(), 1);
        assert.strictEqual(yield* read(local), "only copy");
        if (change === "fail recheck") {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.include(
              CheckpointRollbackService.rollbackFailureClientMessage(result.failure),
              "The conversation was rewound",
            );
          assert.strictEqual(yield* read(tracked), "after");
          assert.strictEqual(yield* run(cwd, "ls-files", "--stage"), index);
          assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
        } else {
          assert.strictEqual(result._tag, "Success");
          assert.strictEqual(yield* read(tracked), "before");
          if (change === "restore rule")
            assert.strictEqual(yield* read(path.join(cwd, "added.txt")), "keep too");
        }
      }),
    ),
);

it.live("reports the number of files kept when external ignore rules changed", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, run } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const tracked = path.join(folders.api, "a.txt");
      const local = path.join(folders.api, "private.local");
      const rules = path.resolve(
        folders.api,
        yield* run(folders.api, "rev-parse", "--git-path", "info/exclude"),
      );
      yield* write(rules, "*.local\n");
      yield* write(local, "only copy");
      yield* thread.turn(1, write(tracked, "before"));
      yield* thread.turn(2, Effect.all([write(rules, ""), write(tracked, "after")]));

      const requestId = CommandId.make("rewind:keep-files");
      yield* thread.rewind(1, requestId);

      assert.strictEqual(yield* read(tracked), "before");
      assert.strictEqual(yield* read(local), "only copy");
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: [],
        untrackedFilesKept: 1,
      });
    }),
  ),
);

it.live("puts restored folders back when a later folder's restore fails", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder, fileSystem } = thread;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), contents),
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Repositories restore in the order the task folder lists them: the last one fails after
      // preflight checks pass because an ignored Git repository occupies a tracked file's path.
      const earlier = [
        folders.shop,
        ...taskFolder.repositories.slice(0, -1).map((repository) => repository.worktreePath),
      ];
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      yield* fileSystem.remove(path.join(last, "a.txt"));
      yield* write(path.join(last, ".gitignore"), "a.txt\n");
      yield* write(path.join(last, "a.txt", ".git", "HEAD"), "ref: refs/heads/main\n");

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.equal(failed.reason, "unexpected-failure");
      assert.deepEqual(
        yield* Effect.forEach(earlier, (folder) => read(path.join(folder, "a.txt"))),
        earlier.map(() => "2"),
      );
      assert.equal(yield* read(path.join(last, "a.txt", ".git", "HEAD")), "ref: refs/heads/main\n");
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "completed"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "ready" });
    }),
  ),
);

it.live.each([{ projectIsRepository: true }, { projectIsRepository: false }])(
  "restores a task folder storage cleanup removed before rewinding it, project is a repository=$projectIsRepository",
  (options) =>
    withThread(options, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read, taskFolder, fileSystem } = thread;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const edit = (contents: string) =>
          Effect.all([
            write(path.join(folders.api, "a.txt"), contents),
            write(path.join(folders.web, "a.txt"), contents),
          ]);
        yield* thread.turn(1, edit("1"));
        yield* thread.turn(2, edit("2"));
        yield* thread.run(folders.api, "switch", "-c", "feature/api");
        const removal = yield* taskFolders.remove({
          root: taskFolder.root,
          force: true,
          forget: false,
          resumeBranch: branch,
          projectCommands: "permitted",
        });
        assert.deepEqual(removal.kept, []);
        assert.isFalse(yield* fileSystem.exists(taskFolder.root));

        yield* thread.rewind(1);

        assert.deepEqual(
          yield* Effect.all([
            read(path.join(folders.shop, "AGENTS.md")),
            read(path.join(folders.api, "a.txt")),
            read(path.join(folders.web, "a.txt")),
          ]),
          ["rules\n", "1", "1"],
        );
        assert.equal(yield* thread.run(folders.web, "rev-parse", "--abbrev-ref", "HEAD"), branch);
        assert.equal(
          yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"),
          "feature/api",
        );
        assert.equal(
          yield* thread.run(folders.api, "for-each-ref", "refs/t3/removed-worktrees/"),
          "",
        );
      }),
    ),
);

it.live("a second rewind does not name a repository the first rewind already restored", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      yield* thread.rewind(0, CommandId.make("command:rewind:first"));
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(0, CommandId.make("command:rewind:second"));

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        [null, null],
      );
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live("a rewind marks a discarded turn's failed repository snapshot stale", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      // web's snapshot of turn 2 failed to capture.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "error" },
      });

      yield* thread.rewind(1);

      assert.equal((yield* thread.recorded).checkpoints.web?.[2], "stale");
    }),
  ),
);

it.live("a rewind past failed captures keeps the refs another home gave the same old names", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, run } = thread;
      const names = yield* CheckpointRefs.CheckpointRefs.pipe(
        Effect.provide(CheckpointRefsTestkit.layerCheckpointRefs()),
      );
      yield* thread.turn(1, write(path.join(folders.web, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const others: Array<readonly [cwd: string, ref: string]> = [];
      for (const scope of checkpointScopes.filter(({ cwd }) => cwd !== folders.api)) {
        const failed = checkpoints.find(
          (checkpoint) => checkpoint.scopeId === scope.id && checkpoint.ordinalWithinScope === 2,
        )!;
        const ref = CheckpointRef.make(`${yield* names.legacyScopePrefix(scope.id)}/ordinal/2`);
        yield* run(scope.cwd, "update-ref", ref, "HEAD");
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: failed.nodeId,
          payload: { ...failed, ref, status: "error" },
        });
        others.push([scope.cwd, ref]);
      }
      assert.lengthOf(others, 2);

      yield* thread.rewind(1);

      assert.equal((yield* thread.recorded).checkpoints.web?.[2], "stale");
      for (const [cwd, ref] of others)
        assert.equal(yield* run(cwd, "for-each-ref", "--format=%(refname)", ref), ref);
    }),
  ),
);

it.live("a rewind marks a linked project folder's discarded root checkpoints stale", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(1);

      assert.deepEqual((yield* thread.recorded).checkpoints.shop, {
        0: "missing",
        1: "missing",
        2: "stale",
        3: "stale",
      });
    }),
  ),
);

it.live.each(["dangling", "missing"])(
  "keeps running turns and rewinding around a worktree whose repository was deleted, its .git file %s",
  (gitfile) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, write, read, taskFolder, state } = thread;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const edit = (contents: string) =>
          Effect.all([
            write(path.join(folders.shop, "a.txt"), contents),
            write(path.join(folders.api, "a.txt"), contents),
            write(path.join(folders.web, "a.txt"), contents),
          ]);
        yield* thread.turn(1, edit("1"));
        yield* thread.turn(2, edit("2"));
        // A found repository, which the project no longer has.
        state.trackedFolders = state.trackedFolders.map((folder) =>
          folder.name === "api" ? { ...folder, discovered: true } : folder,
        );
        const api = taskFolder.repositories.find((entry) => entry.name === "api")!;
        yield* fileSystem.remove(api.repositoryPath, { recursive: true });
        if (gitfile === "missing") yield* fileSystem.remove(path.join(folders.api, ".git"));
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: "permitted",
          recreate: () => Effect.die("nothing to recreate"),
        });

        // The folder around the orphaned worktree leaves it out; its own snapshot is only missing.
        assert.deepEqual(yield* thread.turn(3, edit("3")), {
          shop: ["a.txt"],
          api: [],
          web: ["a.txt"],
        });
        const diff = yield* CheckpointDiffQuery.CheckpointDiffQuery.pipe(
          Effect.flatMap((query) =>
            query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 }),
          ),
        );
        assert.include(diff.diff, "a.txt");
        assert.notInclude(diff.diff, "api/");
        assert.deepEqual(
          diff.repositories?.map((repository) => repository.name),
          ["web"],
        );

        const requestId = CommandId.make("command:rewind:orphaned");
        yield* thread.rewind(1, requestId);

        assert.deepEqual(
          yield* Effect.all([
            read(path.join(folders.shop, "a.txt")),
            read(path.join(folders.api, "a.txt")),
            read(path.join(folders.api, "README.md")),
            read(path.join(folders.web, "a.txt")),
          ]),
          ["1", "3", "start\n", "1"],
        );
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["api"],
        });
        assert.deepEqual(yield* thread.turn(4, edit("4")), {
          shop: ["a.txt"],
          api: [],
          web: ["a.txt"],
        });
      }),
    ),
);

it.live.each([
  { away: "for the whole turn", later: "api" },
  { away: "for the whole turn", later: "web" },
  { away: "as the turn ends", later: "api" },
  { away: "as the turn ends", later: "web" },
] as const)(
  "names a repository that was away $away and came back before a turn edited $later",
  ({ away, later }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, write, read, taskFolder } = thread;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { repositoryPath } = taskFolder.repositories.find((entry) => entry.name === "api")!;
        const elsewhere = `${repositoryPath}-away`;
        const hide = fileSystem.rename(repositoryPath, elsewhere).pipe(Effect.orDie);
        const file = path.join(folders.api, "a.txt");
        yield* thread.turn(1, write(path.join(folders.web, "a.txt"), "1"));
        if (away === "for the whole turn") yield* hide;
        yield* thread.turn(
          2,
          write(file, "2").pipe(Effect.andThen(away === "as the turn ends" ? hide : Effect.void)),
        );
        yield* fileSystem.rename(elsewhere, repositoryPath);
        yield* thread.turn(3, write(path.join(folders[later], "a.txt"), "3"));
        const requestId = CommandId.make("command:rewind:came-back");

        yield* thread.rewind(1, requestId);

        assert.deepEqual(yield* Effect.all([read(file), read(path.join(folders.web, "a.txt"))]), [
          later === "api" ? "3" : "2",
          "1",
        ]);
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["api"],
        });
      }),
    ),
);

it.live.each(["a link", "a gitfile"])(
  "leaves a worktree alone when its .git is %s onto another share, without following it",
  (kind) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-orphaned-" }),
      );
      const share = "//share.test/files/repository";
      const entry = path.join(cwd, ".git");
      if (kind === "a link") yield* fileSystem.symlink(share, entry);
      else yield* fileSystem.writeFileString(entry, `gitdir: ${share}\n`);
      const followed: string[] = [];
      const track = (target: string) => {
        if (target.includes("share.test") || (kind === "a link" && target === entry))
          followed.push(target);
      };

      const orphaned = yield* CheckpointService.isOrphanedCheckout({
        cwd,
        repositoryPath: path.join(cwd, "deleted"),
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          exists: (target) =>
            Effect.andThen(
              Effect.sync(() => track(target)),
              fileSystem.exists(target),
            ),
          stat: (target) =>
            Effect.andThen(
              Effect.sync(() => track(target)),
              fileSystem.stat(target),
            ),
          readFileString: (target, encoding) =>
            Effect.andThen(
              Effect.sync(() => track(target)),
              fileSystem.readFileString(target, encoding),
            ),
        }),
      );

      assert.isTrue(orphaned);
      assert.deepEqual(followed, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a plain worktree's rewind names a submodule whose snapshot was refused", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const child = path.join(folders.shop, "child");
      const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (file) => write(file, contents), { discard: true });
      const contents = Effect.forEach(files, read);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // As a refused capture leaves it: an error on record, and no ref in the submodule.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.ordinalWithinScope !== 2) continue;
        yield* thread.run(child, "update-ref", "-d", checkpoint.ref);
        if (checkpoint.scopeId !== childScope.id) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload: { ...checkpoint, status: "error", files: [] },
        });
      }
      yield* thread.turn(3, edit("3"));
      const requestId = CommandId.make("command:rewind:submodule");

      yield* thread.rewind(2, requestId);

      assert.deepEqual(yield* contents, ["2", "3"]);
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["child"],
      });

      yield* thread.rewind(1);

      assert.deepEqual(yield* contents, ["1", "1"]);
    }),
  ),
);

it.live(
  "a plain worktree's rewind completes when a submodule's snapshots went with its checkout",
  () =>
    withThread({ projectIsRepository: true, submodule: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const child = path.join(folders.shop, "child");
        const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
        const edit = (contents: string) =>
          Effect.forEach(files, (file) => write(file, contents), { discard: true });
        yield* thread.turn(1, edit("1"));
        yield* thread.turn(2, edit("2"));
        for (const { ref } of (yield* thread.records).checkpoints) {
          yield* thread.run(child, "update-ref", "-d", ref);
        }
        const requestId = CommandId.make("command:rewind:recreated");

        yield* thread.rewind(1, requestId);

        assert.deepEqual(yield* Effect.forEach(files, read), ["1", "2"]);
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["child"],
        });
      }),
    ),
);

it.live("a plain worktree's rewind restores a submodule its own records missed a turn of", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const file = path.join(folders.shop, "child", "README.md");
      yield* thread.turn(1, write(path.join(folders.shop, "a.txt"), "1"));
      yield* thread.turn(2, write(file, "two\n"));
      yield* thread.turn(3, write(file, "three\n"));
      // A restart during turn 2 leaves only the baseline turn 3 took.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.scopeId !== childScope.id || checkpoint.ordinalWithinScope === 3) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload:
            checkpoint.ordinalWithinScope === 2
              ? { ...checkpoint, runId: null }
              : { ...checkpoint, status: "stale" },
        });
      }

      yield* thread.rewind(1, CommandId.make("command:rewind:gap"));

      assert.equal(yield* read(file), "start\n");
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live.each(["child", "nested"] as const)(
  "a plain worktree's rewind is refused while its %s submodule is locked",
  (locked) =>
    withThread(
      { projectIsRepository: true, submodule: locked === "nested" ? "nested" : true },
      (thread) =>
        Effect.gen(function* () {
          const { path, folders, write, read } = thread;
          const child = path.join(folders.shop, "child");
          const lockedRepo = locked === "nested" ? path.join(child, "inner path") : child;
          const files = [path.join(folders.shop, "a.txt"), path.join(lockedRepo, "a.txt")] as const;
          const edit = (contents: string) =>
            Effect.forEach(files, (file) => write(file, contents), { discard: true });
          yield* thread.turn(1, edit("1"));
          yield* thread.turn(2, edit("2"));
          const lock = yield* thread.run(lockedRepo, "rev-parse", "--git-path", "index.lock");
          yield* write(path.resolve(lockedRepo, lock), "");

          yield* thread.rewind(1).pipe(Effect.flip);

          assert.equal(thread.conversationRewinds(), 0);
          assert.deepEqual(yield* Effect.forEach(files, read), ["2", "2"]);
          assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);

          // Without a snapshot it is not restored, so its lock is in nobody's way.
          for (const { ref } of (yield* thread.records).checkpoints) {
            yield* thread.run(child, "update-ref", "-d", ref);
          }
          yield* thread.rewind(1);

          assert.deepEqual(yield* Effect.forEach(files, read), ["1", "2"]);
        }),
    ),
);

it.live("a submodule locked after preflight keeps untracked files when its target is empty", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, run } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parentFile = path.join(folders.shop, "README.md");
      const child = path.join(folders.shop, "child");
      const untracked = path.join(child, "notes.txt");
      yield* run(child, "rm", "README.md");
      yield* run(
        child,
        "-c",
        "user.name=Rewind",
        "-c",
        "user.email=rewind@example.test",
        "commit",
        "-m",
        "empty checkout",
      );
      yield* thread.turn(1, write(parentFile, "first"));
      yield* thread.turn(
        2,
        Effect.andThen(write(parentFile, "second"), write(untracked, "latest edits")),
      );
      const lock = path.resolve(child, yield* run(child, "rev-parse", "--git-path", "index.lock"));
      thread.state.beforeProviderRewind = write(lock, "");
      const requestId = CommandId.make("command:rewind:late-lock");

      yield* thread.rewind(1, requestId);

      assert.equal(thread.conversationRewinds(), 1);
      assert.equal(yield* read(parentFile), "first");
      assert.equal(yield* read(untracked), "latest edits");
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["child"],
      });
    }),
  ),
);

it.live("a failed rewind keeps edits made after an earlier rewind that could not be undone", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, fileSystem } = thread;
      const file = path.join(folders.web, "a.txt");
      const newer = path.join(folders.web, "b.txt");
      const lockOf = (cwd: string) =>
        thread
          .run(cwd, "rev-parse", "--git-path", "index.lock")
          .pipe(Effect.map((lock) => path.resolve(cwd, lock)));
      const webLock = yield* lockOf(folders.web);
      const apiLock = yield* lockOf(folders.api);
      const edit = (contents: string) =>
        Effect.all([write(file, contents), write(path.join(folders.api, "a.txt"), contents)]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Locked after preflight, web can be neither restored nor put back.
      thread.state.beforeProviderRewind = write(webLock, "");
      yield* thread.rewind(1, CommandId.make("command:rewind:first")).pipe(Effect.flip);
      yield* fileSystem.remove(webLock);
      assert.equal(yield* read(file), "2");

      yield* write(file, "newer edit");
      yield* write(newer, "newer file");
      thread.state.beforeProviderRewind = write(apiLock, "");
      yield* thread.rewind(1, CommandId.make("command:rewind:second")).pipe(Effect.flip);

      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["newer edit", "newer file"]);

      // The first attempt's snapshot can be the only copy of what it holds, so it stays.
      const preRewindFiles = thread
        .run(folders.web, "for-each-ref", "--format=%(refname)", "refs/t3")
        .pipe(
          Effect.map((refs) => refs.split("\n").filter((ref) => ref.includes("/pre-rewind"))),
          Effect.flatMap(Effect.forEach((ref) => thread.run(folders.web, "show", `${ref}:a.txt`))),
        );
      assert.deepEqual(yield* preRewindFiles, ["2"]);
      yield* fileSystem.remove(apiLock);
      thread.state.beforeProviderRewind = Effect.void;
      yield* thread.rewind(1, CommandId.make("command:rewind:third"));
      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["1", null]);
      assert.deepEqual(yield* preRewindFiles, ["2"]);
    }),
  ),
);
