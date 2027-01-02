import {
  ThreadId,
  type OrchestrationV2LinkOrigin,
  type Project,
  type ProjectId,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  isRegisteredAdminDir,
  linkedAdminDir,
  REMOVAL_MARK,
  undoStoppedRemoval,
} from "../vcs/worktreeRemoval.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { commonGitDirectory } from "../project/worktreeContainer.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeIsManagedWorktreePath,
  makeWorktreeLeadsToForeignShare,
  makeWorktreesDirectoriesHolding,
} from "../worktreesDirectory.ts";
import {
  agentPathLeadsToForeignShare,
  agentPathReach,
  entryLeadsToForeignShare,
  foldersSharingWith,
} from "./foreignShareLinks.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

const isBranchHeldByWorktreeError = Schema.is(GitVcsDriver.BranchHeldByWorktreeError);

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const reason = isBranchHeldByWorktreeError(this.cause)
      ? this.cause.message
      : TaskFolders.taskFolderRefusal(this.cause);
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.${reason === undefined ? "" : ` ${reason}`}`;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// A stopped turn can interrupt recovery after `git worktree add` and before the submodules are in.
// Kept in the worktree's Git admin folder: it outlasts a restart and leaves with the worktree.
const PENDING_SUBMODULES_MARK = "t3-submodules-pending";

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

// Only folders holding nothing but leftovers are cleared, never user files. A link onto another
// share is not followed, so what it leads to cannot be told to be a leftover.
const isLeftoverWorktreeFolder = Effect.fn("isLeftoverWorktreeFolder")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, worktreePath: string) {
    if (yield* entryLeadsToForeignShare(worktreePath, ".git")) return false;
    if (yield* fileSystem.exists(path.join(worktreePath, ".git"))) return false;
    for (const entry of yield* fileSystem.readDirectory(worktreePath)) {
      if (!TaskFolders.LEFTOVER_WORKTREE_ENTRIES.has(entry)) return false;
      if (yield* entryLeadsToForeignShare(worktreePath, entry)) return false;
      const info = yield* fileSystem.stat(path.join(worktreePath, entry));
      if (info.type !== "Directory") return false;
    }
    return true;
  },
  (effect, fileSystem, path) =>
    effect.pipe(
      Effect.orElseSucceed(() => false),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
);

const isRemovedWorktree = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(worktreePath).pipe(
    Effect.orElseSucceed(() => true),
    Effect.flatMap((exists) =>
      exists ? isLeftoverWorktreeFolder(fileSystem, path, worktreePath) : Effect.succeed(true),
    ),
  );

// A checkout that is gone or holds only leftovers, which restoring would check out again.
export const makeFindRemovedWorktree = Effect.fn("makeFindRemovedWorktree")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const leadsToShare = yield* makeWorktreeLeadsToForeignShare;
  const isRemoved = (worktreePath: string) => isRemovedWorktree(fileSystem, path, worktreePath);
  return Effect.fn("findRemovedWorktree")(function* (
    thread: Pick<WorktreeThread, "worktreePath" | "branch">,
  ) {
    const { worktreePath } = thread;
    if (worktreePath === null || thread.branch === null) return Option.none<string>();
    if (yield* leadsToShare(worktreePath)) return Option.none<string>();
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder === null) {
      return (yield* isRemoved(worktreePath)) && (yield* isManagedWorktreePath(worktreePath))
        ? Option.some(worktreePath)
        : Option.none<string>();
    }
    if (!(yield* leadsToShare(taskFolder.projectPath, taskFolder.projectRoot))) {
      // A project folder that is not a checkout itself may hold nothing but its repositories' links.
      const removed = taskFolder.projectIsWorktree
        ? yield* isRemoved(taskFolder.projectPath)
        : !(yield* fileSystem
            .exists(taskFolder.projectPath)
            .pipe(Effect.orElseSucceed(() => true)));
      if (removed) return Option.some(taskFolder.projectPath);
    }
    for (const { worktreePath, repositoryPath } of taskFolder.repositories) {
      if (yield* leadsToShare(worktreePath, repositoryPath)) continue;
      if (yield* isRemoved(worktreePath)) return Option.some(worktreePath);
    }
    return Option.none<string>();
  });
});

/** What keeps a folder from being opened. */
export interface FolderRefusal {
  /** The entry that may lead onto another share. */
  readonly entry: string;
  /** The project that holds the folder cannot be resolved now, so nothing says where it leads. */
  readonly unresolved: boolean;
}

/** Why nothing may run in `folder` of a thread, its worktree by default, or undefined when it may. */
const makeWorktreeRefusal = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const foreignEntry = yield* TaskFolders.makeCheckoutForeignEntry;
  const worktreesDirectoriesHolding = yield* makeWorktreesDirectoriesHolding;
  const chosenFolders = projects.chosenFolders.pipe(Effect.orElseSucceed(() => []));
  /** Judges a folder by the one people chose that holds it; one in none is itself their choice. */
  const projectFolderRefusal = Effect.fnUntraced(
    function* (folder: string) {
      if ((yield* HostProcess.Platform) !== "win32") return undefined;
      const chosen = yield* chosenFolders;
      const holds = (root: string) => isWithinRoot(path, folder, root);
      const holding = chosen.filter(holds);
      if (holding.length === 0) return undefined;
      const reach = yield* agentPathReach({
        target: folder,
        folders: [...holding, ...(yield* worktreesDirectoriesHolding(folder))],
      });
      if (reach === "reached") return undefined;
      const others = chosen.filter((root) => !holds(root));
      return (yield* agentPathLeadsToForeignShare({
        target: folder,
        folders: yield* foldersSharingWith(folder, others),
      }))
        ? { entry: folder, unresolved: reach === "unresolved" }
        : undefined;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  return Effect.fn("worktreeRefusal")(function* (
    thread: Pick<WorktreeThread, "projectId" | "worktreePath"> | null,
    folder = thread?.worktreePath ?? null,
  ): Effect.fn.Return<FolderRefusal | undefined> {
    if (folder === null) return undefined;
    const worktreePath = thread?.worktreePath ?? null;
    // Where the thread's own worktree is kept is its owner's choice.
    if (worktreePath === null || !isWithinRoot(path, folder, worktreePath)) {
      const refusal = yield* projectFolderRefusal(folder);
      if (refusal !== undefined) return refusal;
    }
    const unexplained = yield* foreignEntry(folder);
    if (unexplained === undefined) return undefined;
    const refused = ({ entry }: { readonly entry: string }) => ({ entry, unresolved: false });
    if (thread === null) {
      // No thread says whose worktree this is, so any project may vouch for it.
      const vouching = yield* foldersSharingWith(unexplained.leadsTo, yield* chosenFolders).pipe(
        Effect.provideService(Path.Path, path),
      );
      for (const chosen of vouching) {
        if ((yield* foreignEntry(folder, chosen)) === undefined) return undefined;
      }
      return refused(unexplained);
    }
    // The project's own share is one its owner chose, and so is that of a repository added to it.
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const refusal = yield* foreignEntry(folder, project?.workspaceRoot);
    if (refusal === undefined) return undefined;
    const taskFolder = yield* taskFolders.find(folder).pipe(Effect.orElseSucceed(() => null));
    const added = taskFolder?.repositories.find(
      ({ repositoryPath, worktreePath }) =>
        isWithinRoot(path, folder, worktreePath) &&
        !isWithinRoot(path, repositoryPath, taskFolder.projectRoot),
    );
    if (added === undefined) return refused(refusal);
    const stillRefused = yield* foreignEntry(folder, added.repositoryPath);
    return stillRefused === undefined ? undefined : refused(stillRefused);
  });
});

/**
 * Checks a removed worktree out again on what storage cleanup recorded it had, which is not always
 * the thread's branch. Returns the record, which the caller forgets once it keeps the checkout, or
 * null when there is none.
 */
export const addSavedCheckout = Effect.fn("restoreMissingWorktree.addSavedCheckout")(function* (
  gitWorkflow: GitWorkflowService.GitWorkflowService["Service"],
  input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
  createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
) {
  const { cwd, worktreePath } = input;
  const saved = yield* gitWorkflow.findSavedWorktreeHead({ cwd, path: worktreePath });
  if (saved === null) return null;
  const { refName, savedRef } = saved;
  // Only the branch it comes back on has to be free, not the thread's.
  const branch: { readonly branch?: string } = refName === savedRef ? {} : { branch: refName };
  yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, ...branch }).pipe(
    // Git detaches HEAD for a ref outside refs/heads.
    Effect.andThen(
      gitWorkflow.createWorktree({ cwd, refName, path: worktreePath }, createWorktreeOptions),
    ),
    Effect.mapError(
      (cause) =>
        new WorktreeRecreateError({
          worktreePath,
          branch: branch.branch ?? input.branch,
          cause,
        }),
    ),
  );
  return saved;
});

export const makeRestoreMissingWorktree = Effect.fn("makeRestoreMissingWorktree")(function* (
  markSetupPending: (worktreePath: string) => Effect.Effect<void>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const worktreeRefusal = yield* makeWorktreeRefusal;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  const isLeftoverFolder = (worktreePath: string) =>
    isLeftoverWorktreeFolder(fileSystem, path, worktreePath);
  // `git worktree add` refuses a non-empty target but accepts an empty one. Keep the folder
  // itself: Windows cannot remove a folder that is still a terminal's or provider's cwd.
  const clearLeftovers = (worktreePath: string) =>
    fileSystem
      .readDirectory(worktreePath)
      .pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
            { discard: true },
          ),
        ),
      );
  // A failed hook can leave a usable checkout. Record its pending setup even if the turn stops.
  const markRetainedCheckout = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((checkedOut) => (checkedOut ? markSetupPending(worktreePath) : Effect.void)),
      Effect.uninterruptible,
    );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const readableAdminDir = Effect.fn("restoreMissingWorktree.readableAdminDir")(
    function* (cwd: string, worktreePath: string) {
      if (yield* entryLeadsToForeignShare(worktreePath, ".git")) return null;
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      // The file may name any share; only one the repository is on can hold its worktrees.
      const folders = [yield* commonGitDirectory(cwd)];
      for (const mark of [REMOVAL_MARK, PENDING_SUBMODULES_MARK]) {
        const target = path.join(adminDir, mark);
        if (yield* agentPathLeadsToForeignShare({ target, folders })) return null;
      }
      return (yield* isRegisteredAdminDir({ adminDir, worktreePath, repository: cwd }))
        ? adminDir
        : null;
    },
    Effect.orElseSucceed(() => null),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const recordPendingSubmodules = Effect.fn("restoreMissingWorktree.recordPendingSubmodules")(
    function* (cwd: string, worktreePath: string) {
      const adminDir = yield* readableAdminDir(cwd, worktreePath);
      if (adminDir === null) return null;
      const mark = path.join(adminDir, PENDING_SUBMODULES_MARK);
      yield* fileSystem.writeFileString(mark, "");
      return mark;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Every turn start asks, so one listing of the small admin folder answers for both marks.
  const findInterrupted = Effect.fn("restoreMissingWorktree.findInterrupted")(
    function* (cwd: string, worktreePath: string) {
      const adminDir = yield* readableAdminDir(cwd, worktreePath);
      if (adminDir === null) return null;
      const names = yield* fileSystem.readDirectory(adminDir);
      return {
        adminDir,
        removal: names.includes(REMOVAL_MARK),
        submodules: names.includes(PENDING_SUBMODULES_MARK),
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => null),
  );
  const finishInterrupted = Effect.fn("restoreMissingWorktree.finishInterrupted")(
    function* (checkout: { readonly cwd: string; readonly worktreePath: string }) {
      const interrupted = yield* findInterrupted(checkout.cwd, checkout.worktreePath);
      if (interrupted?.removal)
        yield* undoStoppedRemoval(checkout.worktreePath, interrupted.adminDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      if (!interrupted?.submodules) return;
      const mark = path.join(interrupted.adminDir, PENDING_SUBMODULES_MARK);
      yield* Effect.logWarning("finishing an interrupted worktree checkout", checkout);
      yield* gitWorkflow.updateWorktreeSubmodules(checkout);
      yield* fileSystem.remove(mark, { force: true });
    },
  );

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
        return { refName, baseRefName: refName };
      }
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const addCheckout = Effect.fn("restoreMissingWorktree.addCheckout")(function* (
    input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
    createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const { cwd, worktreePath, branch } = input;
    yield* TaskFolders.makeWorktreeParent(worktreePath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const saved = yield* addSavedCheckout(gitWorkflow, input, createWorktreeOptions);
    if (saved !== null) {
      yield* gitWorkflow.forgetWorktreeHead({ cwd, saved }).pipe(Effect.ignore({ log: true }));
      return;
    }
    yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, branch });
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const remoteName = yield* gitWorkflow
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch);
    if (pushedRef !== null) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: pushedRef, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createWorktreeOptions,
    );
  });
  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (
    input: Parameters<typeof addCheckout>[0],
  ) {
    let mark: string | null = null;
    yield* addCheckout(input, {
      progress: {
        onWorktreeClaimed: (worktreePath) =>
          recordPendingSubmodules(input.cwd, worktreePath).pipe(
            Effect.map((pending) => {
              mark = pending;
            }),
            Effect.ignore({ log: true }),
          ),
      },
    }).pipe(
      // A failed or stopped post-checkout hook can leave the worktree before the claim callback.
      Effect.onError(() =>
        mark !== null
          ? Effect.void
          : recordPendingSubmodules(input.cwd, input.worktreePath).pipe(
              Effect.ignore({ log: true }),
            ),
      ),
    );
    if (mark !== null) yield* fileSystem.remove(mark, { force: true });
  });

  return Effect.fn("restoreMissingWorktree")(function* (thread: WorktreeThread) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return;
    // Succeeding here would let the caller run in the folder.
    const refusal = yield* worktreeRefusal(thread);
    if (refusal !== undefined) {
      return yield* new WorktreeRecreateError({
        worktreePath,
        branch: branch ?? "HEAD",
        cause: TaskFolders.leadsToShareRefusal(refusal.entry),
      });
    }
    if (branch === null) return yield* recreateScratchFolder(thread, worktreePath);
    // A task folder can miss one repository's worktree while the thread's own folder is there.
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder !== null) {
      // An empty plain project folder lost only its repositories, so it counts only when gone.
      const folderRemoved = taskFolder.projectIsWorktree
        ? isRemovedWorktree(fileSystem, path, worktreePath)
        : fileSystem.exists(worktreePath).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => true),
          );
      // Setup ran in the thread's own folder, so only that folder coming back needs it again.
      const removed = yield* folderRemoved;
      yield* taskFolders
        .restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
          recreate: (checkout) =>
            Effect.logWarning("recreating missing worktree", {
              threadId: thread.id,
              worktreePath: checkout.worktreePath,
              branch,
            }).pipe(
              Effect.andThen(isLeftoverFolder(checkout.worktreePath)),
              Effect.flatMap((leftover) =>
                leftover ? clearLeftovers(checkout.worktreePath) : Effect.void,
              ),
              Effect.andThen(
                recreateMissingWorktree({
                  cwd: checkout.repositoryPath,
                  worktreePath: checkout.worktreePath,
                  branch,
                }),
              ),
              Effect.mapError((cause) =>
                cause._tag === "WorktreeRecreateNoBaseError" ||
                cause._tag === "WorktreeRecreateError"
                  ? cause
                  : new WorktreeRecreateError({
                      worktreePath: checkout.worktreePath,
                      branch,
                      cause,
                    }),
              ),
            ),
        })
        .pipe(
          Effect.andThen(
            Effect.forEach(
              [
                ...(taskFolder.projectIsWorktree
                  ? [{ cwd: taskFolder.projectRoot, worktreePath: taskFolder.projectPath }]
                  : []),
                ...taskFolder.repositories.map((repository) => ({
                  cwd: repository.repositoryPath,
                  worktreePath: repository.worktreePath,
                })),
              ],
              finishInterrupted,
              { discard: true },
            ),
          ),
          Effect.tapError(() => (removed ? markRetainedCheckout(worktreePath) : Effect.void)),
          Effect.mapError((cause) =>
            cause._tag === "WorktreeRecreateError" || cause._tag === "WorktreeRecreateNoBaseError"
              ? cause
              : new WorktreeRecreateError({ worktreePath, branch, cause }),
          ),
        );
      if (!removed || (yield* folderRemoved)) return;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      return project === undefined ? undefined : { project, worktreePath };
    }
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    const leftover = exists && (yield* isLeftoverFolder(worktreePath));
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) return;
    const interrupted =
      exists && !leftover ? yield* findInterrupted(project.workspaceRoot, worktreePath) : null;
    if (interrupted?.removal) {
      yield* undoStoppedRemoval(worktreePath, interrupted.adminDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    }
    const pending = interrupted?.submodules === true;
    if (!(yield* isManagedWorktreePath(worktreePath))) return;
    if (exists && !leftover && !pending) {
      const isFile = yield* fileSystem.stat(worktreePath).pipe(
        Effect.map(({ type }) => type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!isFile) return;
      return yield* new WorktreeRecreateError({
        worktreePath,
        branch,
        cause: TaskFolders.placeTakenRefusal(worktreePath),
      });
    }
    if (pending) {
      yield* finishInterrupted({ cwd: project.workspaceRoot, worktreePath }).pipe(
        Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
      );
    } else {
      yield* Effect.logWarning("recreating missing worktree", {
        threadId: thread.id,
        worktreePath,
        branch,
      });
      yield* (leftover ? clearLeftovers(worktreePath) : Effect.void).pipe(
        Effect.andThen(
          recreateMissingWorktree({ cwd: project.workspaceRoot, worktreePath, branch }),
        ),
        Effect.tapError(() => markRetainedCheckout(worktreePath)),
        Effect.mapError((cause) =>
          cause._tag === "WorktreeRecreateNoBaseError" || cause._tag === "WorktreeRecreateError"
            ? cause
            : new WorktreeRecreateError({ worktreePath, branch, cause }),
        ),
      );
    }
    return { project, worktreePath };
  });
});

type RestoreError = WorktreeRecreateError | WorktreeRecreateNoBaseError;

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore` for a caller already holding the worktree's workspace lease. */
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /**
     * Why nothing may run in `folder`, the thread's worktree by default, or undefined when it may.
     * Null for a terminal no thread owns.
     */
    readonly refusal: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath"> | null,
      folder?: string,
    ) => Effect.Effect<FolderRefusal | undefined>;
    /** Records that a recreated checkout still needs its setup. */
    readonly markSetupPending: (worktreePath: string) => Effect.Effect<void>;
    /** A checkout this service recreated whose setup has not succeeded yet. */
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined>;
    readonly setupDone: (worktreePath: string) => Effect.Effect<void, PlatformError.PlatformError>;
    /**
     * Runs `setup` only while no other setup for the checkout runs and it is still pending, so
     * threads sharing it run it once. `recreated` runs it even when the marker write failed.
     */
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
      options: { readonly recreated: boolean },
    ) => Effect.Effect<A | undefined, E, R>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Sends and terminals restore before dispatch, so turn start finds the checkout present and
    // runs setup from this marker. It lives on disk, is keyed by checkout and is cleared only
    // once setup succeeds, so a failed, stopped or restarted setup runs again on the next turn.
    const pendingSetupDir = path.join(stateDir, "pending-worktree-setup");
    const digest = yield* Digest.Digest;
    const pendingSetupMarker = Effect.fn("ThreadWorktreeRestore.pendingSetupMarker")(
      (worktreePath: string) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(path.resolve(worktreePath)))
          .pipe(Effect.map((hash) => path.join(pendingSetupDir, Hex.encode(hash)))),
    );
    // The marker stays until setup succeeds, so this keeps a second thread sharing the checkout
    // from starting the same setup while the first one runs.
    const setupRunning = new Set<string>();
    const setupPendingInMemory = new Set<string>();
    const hasPendingSetup = (worktreePath: string) =>
      setupPendingInMemory.has(path.resolve(worktreePath))
        ? Effect.succeed(true)
        : pendingSetupMarker(worktreePath).pipe(
            Effect.flatMap((marker) => fileSystem.exists(marker)),
            Effect.orElseSucceed(() => false),
          );
    const markSetupPending = Effect.fn("ThreadWorktreeRestore.markSetupPending")(function* (
      worktreePath: string,
    ) {
      yield* fileSystem.makeDirectory(pendingSetupDir, { recursive: true }).pipe(
        Effect.andThen(pendingSetupMarker(worktreePath)),
        Effect.flatMap((marker) => fileSystem.writeFileString(marker, "")),
        Effect.catch((cause) => {
          setupPendingInMemory.add(path.resolve(worktreePath));
          return Effect.logWarning("failed to record pending worktree setup", {
            worktreePath,
            cause,
          });
        }),
      );
    });
    const restore = yield* makeRestoreMissingWorktree(markSetupPending);
    const restoreLeased = Effect.fn("ThreadWorktreeRestore.restoreLeased")(
      function* (thread: WorktreeThread) {
        const result = yield* restore(thread);
        if (result !== undefined) yield* markSetupPending(result.worktreePath);
      },
      // A cancelled request must not leave a recreated checkout without its pending setup.
      Effect.uninterruptible,
    );
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")((thread: WorktreeThread) =>
        thread.worktreePath === null
          ? restoreLeased(thread)
          : withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread)),
      ),
      restoreLeased,
      refusal: yield* makeWorktreeRefusal,
      markSetupPending,
      pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function* ({
        projectId,
        worktreePath,
      }: Pick<WorktreeThread, "projectId" | "worktreePath">) {
        if (worktreePath === null || setupRunning.has(path.resolve(worktreePath))) return undefined;
        if (!(yield* hasPendingSetup(worktreePath))) return undefined;
        // A failed lookup leaves the marker, so setup runs on the next turn.
        const project = yield* projects.getById(projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        return project === undefined ? undefined : { project, worktreePath };
      }),
      // A marker left behind would rerun setup on the retried start, so this fails instead.
      setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function* (worktreePath: string) {
        const marker = yield* pendingSetupMarker(worktreePath);
        yield* fileSystem.remove(marker, { force: true }).pipe(
          // A regular file in place of the setup directory means the marker cannot exist.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.void,
          ),
        );
        setupPendingInMemory.delete(path.resolve(worktreePath));
      }),
      runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
        worktreePath: string,
        setup: Effect.Effect<A, E, R>,
        { recreated }: { readonly recreated: boolean },
      ) {
        const key = path.resolve(worktreePath);
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => !setupRunning.has(key) && setupRunning.add(key).has(key)),
          // Another thread may have read the marker before this one's setup finished.
          (claimed): Effect.Effect<A | undefined, E, R> =>
            !claimed
              ? Effect.undefined
              : recreated
                ? setup
                : Effect.flatMap(hasPendingSetup(worktreePath), (pending) =>
                    pending ? setup : Effect.undefined,
                  ),
          (claimed) => Effect.sync(() => claimed && setupRunning.delete(key)),
        );
      }),
    };
  }),
);

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function* <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath = thread?.worktreePath ?? null;
    const target = input.cwd ?? worktreePath;
    if (target === null) return { input, recover: TerminalCwdRecovery.defaultValue() };
    // A task folder's other checkouts are beside or below the thread's own.
    const cwd = path.resolve(target);
    const refusal = yield* worktreeRestore.refusal(thread, cwd);
    // Opening it anyway could reach a share once it answers, so this fails without looking.
    if (refusal?.unresolved) return yield* new TerminalCwdNotFoundError({ cwd });
    if (refusal !== undefined) {
      const detail = `Terminal cannot open in ${cwd}: ${refusal.entry} may lead onto another network share. Remove the link before retrying.`;
      return yield* new TerminalCwdStatError({
        cwd,
        detail,
        cause: TaskFolders.leadsToShareRefusal(refusal.entry),
      });
    }
    if (thread === null || worktreePath === null || !isWithinRoot(path, cwd, worktreePath)) {
      return { input, recover: TerminalCwdRecovery.defaultValue() };
    }
    const recover = (error: TerminalCwdNotFoundError) =>
      worktreeRestore.restoreLeased(thread).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to recreate missing worktree", {
            threadId: thread.id,
            worktreePath,
            cause,
          }).pipe(Effect.andThen(Effect.fail(error))),
        ),
      );
    // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
    return { input: { ...input, worktreePath }, recover };
  });
});
