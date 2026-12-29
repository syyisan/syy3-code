import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { recordedProcessRuns } from "../process/processStart.ts";
import { commonGitDirectory, parseGitfileTarget } from "../project/worktreeContainer.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { retryIndexPublish } from "./GitVcsDriverCore.ts";
import { moveIfAbsent, type MoveIfAbsentError } from "./moveIfAbsent.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "./removeEmptyDirectory.ts";
import { WORKTREE_IN_USE_EXIT_CODE } from "./worktreeContentsWorker.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const STATUS_CHECK_MAX_BYTES = 64 * 1024;
const STDERR_TAIL_CHARS = 2000;
// The last group is the key of who asked for which branch, when the creation was told.
export const CREATION_LOCK_REASON =
  /^t3-create-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-([0-9a-f]{16}))?$/;
// Kept in the worktree's Git admin folder while its files move out, naming where they go. It
// outlasts a killed server and leaves with the worktree.
export const REMOVAL_MARK = "t3-removing";
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;
// Each attempt moves every file out and back, so a large worktree does not repeat that for long.
const IN_USE_RETRY_WINDOW_MS = 30_000;
const RUNNING_REMOVAL_CHECKS = 50;
const PUT_BACK_PASSES = 3;
const RUNNING_REMOVAL_CHECK_INTERVAL = "100 millis";

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
export const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

// Git's own refusals, worded the way it prints them.
const removalRefusal = (operation: string, cwd: string, message: string, cause?: unknown) =>
  new GitCommandError({
    operation,
    command: "git worktree remove",
    cwd,
    detail: `fatal: ${message}`,
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * Fails for a locked worktree. Git only refuses one at removal, so whatever deletes or
 * rewrites anything in a checkout before that asks here first. Git counts the file's
 * existence as a lock. T3 passes at most one `--force`, which never removes a locked
 * worktree. Anything but a confirmed absence refuses.
 */
export const refuseLockedWorktree = Effect.fn("WorktreeRemoval.refuseLockedWorktree")(
  function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly adminDir: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const refuse = (message: string, cause?: unknown) =>
      removalRefusal(input.operation, input.cwd, message, cause);
    const lockFile = path.join(input.adminDir, "locked");
    const locked = yield* fileSystem.stat(lockFile).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(refuse(`cannot inspect the lock of '${input.worktreePath}'`, error)),
      ),
    );
    if (!locked) return;
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    // Storage cleanup reports only the first line. The reason alone cannot prove the lock is stale.
    if (CREATION_LOCK_REASON.test(reason)) {
      return yield* refuse(
        `cannot remove a locked working tree (${reason}). If T3 worktree creation was interrupted, confirm this is still your lock and that Git and all hooks have stopped. Save any local work, run 'git worktree unlock -- .' from the worktree root, then retry cleanup.`,
      );
    }
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  },
);

/** A linked worktree's folder under its repository's `.git/worktrees`, read without Git. */
export const linkedAdminDir = Effect.fn("WorktreeRemoval.linkedAdminDir")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(worktreePath, ".git")).pipe(
    Effect.map((contents) =>
      Option.map(Option.fromUndefinedOr(parseGitfileTarget(contents)), (target) =>
        path.resolve(worktreePath, target),
      ),
    ),
    Effect.catch(() => annexedAdminDir(worktreePath)),
  );
});

/** Windows paths ignore case. Elsewhere two paths can differ only in case, so the files decide. */
const samePath = Effect.fnUntraced(
  function* (left: string, right: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    if (yield* HostProcess.isWindows) {
      const [a, b] = yield* Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]);
      return a.toLowerCase() === b.toLowerCase();
    }
    const [a, b] = yield* Effect.all([fileSystem.stat(left), fileSystem.stat(right)]);
    return a.dev === b.dev && Option.isSome(a.ino) && a.ino.value === Option.getOrUndefined(b.ino);
  },
  Effect.orElseSucceed(() => false),
);

/** Whether an admin folder's own `gitdir` names this worktree. */
const pointsBackTo = Effect.fnUntraced(
  function* (adminDir: string, worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gitdir = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
    const backlink = path.resolve(adminDir, gitdir.trim());
    // Folders, not `.git` files: a hard-linked copy of the checkout shares its `.git` file.
    return (
      path.basename(backlink) === ".git" && (yield* samePath(path.dirname(backlink), worktreePath))
    );
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Whether `adminDir`, which a worktree's own `.git` file names, really is that worktree's folder
 * in `repository`. Anything can write that file, so ask before acting on what the folder holds.
 */
export const isRegisteredAdminDir = Effect.fn("WorktreeRemoval.isRegisteredAdminDir")(
  function* (input: {
    readonly adminDir: string;
    readonly worktreePath: string;
    /** The repository, a folder in it, or another of its worktrees. */
    readonly repository: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const holds = (gitDirectory: string) =>
      samePath(path.join(gitDirectory, "worktrees"), path.dirname(input.adminDir));
    let folder = path.resolve(input.repository);
    while (!(yield* fileSystem.exists(path.join(folder, ".git")))) {
      const isBare =
        (yield* fileSystem.exists(path.join(folder, "HEAD"))) &&
        (yield* fileSystem.exists(path.join(folder, "objects")));
      if (isBare)
        return (yield* holds(folder)) && (yield* pointsBackTo(input.adminDir, input.worktreePath));
      const parent = path.dirname(folder);
      if (parent === folder) return false;
      folder = parent;
    }
    return (
      (yield* holds(yield* commonGitDirectory(folder))) &&
      (yield* pointsBackTo(input.adminDir, input.worktreePath))
    );
  },
  Effect.orElseSucceed(() => false),
);

/** Runs `effect` while a read-only folder can be written, then makes it read-only again. */
const withWritableFolder = Effect.fnUntraced(function* <A, E, R>(
  folder: string,
  effect: Effect.Effect<A, E, R>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { mode } = yield* fileSystem.stat(folder);
  if ((mode & 0o200) !== 0) return yield* effect;
  return yield* Effect.acquireUseRelease(
    // Another user's folder keeps its mode, and may still take writes.
    fileSystem.chmod(folder, mode | 0o200).pipe(Effect.ignore),
    () => effect,
    // Gone when `effect` removed it.
    () => fileSystem.chmod(folder, mode).pipe(Effect.ignore),
  );
});

/** Moving a folder to another parent needs write access to the folder itself. */
const renameFolder = Effect.fnUntraced(function* (source: string, target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { mode } = yield* fileSystem.stat(source);
  if ((mode & 0o200) !== 0) return yield* fileSystem.rename(source, target);
  yield* fileSystem.chmod(source, mode | 0o200);
  yield* fileSystem
    .rename(source, target)
    .pipe(Effect.onError(() => fileSystem.chmod(source, mode).pipe(Effect.ignore)));
  yield* fileSystem.chmod(target, mode);
}, Effect.uninterruptible);

/**
 * Moves everything in `from` to `to`. What `to` already has is newer, so it stays: "conflict".
 * "unfinished" is a folder that something kept writing into, for another undo to finish.
 */
const putBack = Effect.fnUntraced(function* (
  from: string,
  to: string,
): Effect.fn.Return<
  "moved" | "conflict" | "unfinished",
  PlatformError.PlatformError | MoveIfAbsentError | RemoveEmptyDirectoryError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const moveEntries = Effect.gen(function* () {
    let conflict = false;
    let unfinished = false;
    for (const { name, type: listed } of yield* fileSystem.readDirectoryEntries(from)) {
      const source = path.join(from, name);
      const target = path.join(to, name);
      // Not every file system lists what an entry is.
      const type = listed === "Unknown" ? (yield* fileSystem.lstat(source)).type : listed;
      if (type !== "Directory") {
        if (!(yield* moveIfAbsent(source, target))) conflict = true;
        continue;
      }
      const existing = yield* fileSystem
        .lstat(target)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (existing === null) yield* renameFolder(source, target);
      else if (
        existing.type !== "Directory" ||
        // Files cannot be renamed into or out of a Btrfs subvolume, which has its own device number.
        (yield* fileSystem.lstat(source)).dev !== existing.dev
      )
        conflict = true;
      else {
        const result = yield* putBack(source, target);
        if (result === "conflict") conflict = true;
        if (result === "unfinished") unfinished = true;
      }
    }
    if (unfinished) return "unfinished" as const;
    if (conflict) return "conflict" as const;
    // Only an empty folder goes, so files that reached it since the listing stay.
    return (yield* removeEmptyDirectory(from)) ? ("moved" as const) : null;
  });
  const moveAll = Effect.gen(function* () {
    for (let pass = 0; pass < PUT_BACK_PASSES; pass++) {
      const result = yield* moveEntries;
      if (result !== null) return result;
    }
    return "unfinished" as const;
  });
  return yield* withWritableFolder(from, withWritableFolder(to, moveAll));
});

const RemovalMark = Schema.Struct({
  aside: Schema.String,
  pid: Schema.Int,
  start: Schema.NullOr(Schema.String),
});
const decodeRemovalMark = Schema.decodeUnknownOption(Schema.fromJsonString(RemovalMark));

const readRemovalMark = Effect.fnUntraced(function* (mark: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(mark)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (contents === null) return null;
  // Marks were only the folder's path before they named the worker.
  return Option.getOrElse(decodeRemovalMark(contents), () => ({
    aside: contents,
    pid: null,
    start: null,
  }));
});

/**
 * Puts back what a killed removal had moved (see `worktreeContentsWorker.ts`); fails while it still
 * runs. Hold the worktree's workspace lease and check `isRegisteredAdminDir` first. The worker
 * finishes one folder before the next, so all but the folders on one path return in one rename.
 */
export const undoStoppedRemoval = Effect.fn("WorktreeRemoval.undoStoppedRemoval")(function* (
  worktreePath: string,
  adminDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mark = path.join(adminDir, REMOVAL_MARK);
  let removal = yield* readRemovalMark(mark);
  // A worker whose server crashed stops at its next file, so a new server rarely waits here.
  for (let checks = 0; removal !== null && removal.pid !== null; checks++) {
    const { pid, start } = removal;
    const runs = yield* Effect.promise(() =>
      recordedProcessRuns({ pid, start }, mark).catch(() => false),
    );
    if (!runs) {
      // It may have finished, mark and all, after the mark was read.
      const { aside } = removal;
      removal = yield* readRemovalMark(mark);
      if (removal === null || removal.aside === aside) break;
      continue;
    }
    if (checks === RUNNING_REMOVAL_CHECKS)
      return yield* PlatformError.systemError({
        _tag: "Busy",
        module: "WorktreeRemoval",
        method: "undoStoppedRemoval",
        pathOrDescriptor: worktreePath,
        description: `Process ${pid} is still removing this worktree. Try again once it has finished.`,
      });
    yield* Effect.sleep(RUNNING_REMOVAL_CHECK_INTERVAL);
    removal = yield* readRemovalMark(mark);
  }
  if (removal === null) return;
  const { aside } = removal;
  const root = yield* fileSystem.realPath(worktreePath);
  const isWindows = yield* HostProcess.isWindows;
  const fold = (value: string) => (isWindows ? value.toLowerCase() : value);
  // A mark cut short while it was written names no such folder, and nothing had moved yet.
  if (
    fold(path.dirname(aside)) === fold(path.dirname(root)) &&
    fold(path.basename(aside)).startsWith(fold(`${path.basename(root)}.removing-`))
  ) {
    // The worker made a folder. Whatever took its place is not the worktree's, nor what it links to.
    const found = yield* fileSystem.lstat(aside).pipe(
      Effect.map((info) => info.type),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    );
    if (found === "Directory") {
      yield* Effect.logWarning("undoing a stopped worktree removal", { worktreePath, aside });
      const result = yield* putBack(aside, root);
      if (result === "unfinished")
        // The mark stays, so the next undo returns what arrived since.
        return yield* Effect.logWarning(
          "something still writes to files a stopped worktree removal moved",
          { worktreePath, aside },
        );
      if (result === "conflict")
        yield* Effect.logWarning(
          "kept files a stopped worktree removal moved and that exist again",
          { worktreePath, aside },
        );
    } else if (found !== null) {
      yield* Effect.logWarning("left alone what replaced a stopped worktree removal's folder", {
        worktreePath,
        aside,
        found,
      });
    }
  }
  yield* fileSystem.remove(mark, { force: true });
});

/**
 * Removing a worktree with `node_modules` in the server process would stall its other file I/O
 * for minutes. A child process removes the folder instead, or leaves it as it was and returns
 * why (see `removeWorktreeContents`).
 */
const removeFolder = Effect.fn("WorktreeRemoval.removeFolder")(function* (
  worktreePath: string,
  adminDir: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [
        ...((yield* HostProcess.IsExecutable) ? [] : [entry]),
        "__remove-worktree-contents",
        worktreePath,
        path.join(adminDir, REMOVAL_MARK),
        String(process.pid),
      ],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return exitCode === 0
    ? undefined
    : {
        inUse: exitCode === WORKTREE_IN_USE_EXIT_CODE,
        cause: stderr.trim().slice(-STDERR_TAIL_CHARS) || `exited with code ${exitCode}`,
      };
}, Effect.scoped);

/** Follows the reason a move failed, when its checkout could not be taken back. */
export const keptWorktreeNote = (worktreePath: string) =>
  `The folder made for it could not be removed and is still at ${worktreePath}.`;

/**
 * What tells one worktree from another later made or linked at its path, or null when that cannot
 * be read. Creation times are in it because a file system can reuse a deleted folder's inode.
 */
export const worktreeIdentity = Effect.fn("WorktreeRemoval.worktreeIdentity")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realPath = yield* fileSystem.realPath(worktreePath);
    // git-annex can swap the `.git` file for its symlink after the identity was read.
    const annexed = yield* annexedAdminDir(realPath);
    const adminDir = yield* fileSystem.realPath(
      Option.isSome(annexed)
        ? annexed.value
        : path.resolve(
            realPath,
            (yield* fileSystem.readFileString(path.join(realPath, ".git")))
              .replace(/^gitdir: /, "")
              .trim(),
          ),
    );
    const folders = yield* Effect.forEach([realPath, adminDir], (folder) =>
      fileSystem
        .stat(folder)
        .pipe(
          Effect.map(({ type, dev, ino, birthtime }) =>
            type === "Directory" && Option.isSome(ino) && Option.isSome(birthtime)
              ? `${dev}:${ino.value}:${birthtime.value.getTime()}`
              : null,
          ),
        ),
    );
    return folders.includes(null) ? null : [realPath, adminDir, ...folders].join("\0");
  },
  Effect.orElseSucceed(() => null),
);

/**
 * Git drops a worktree's metadata even when it fails to delete the folder partway, leaving a
 * folder no repository lists; Git for Windows before 2.54 also follows NTFS junctions. So mirror
 * Git's removal checks, remove the folder whole or not at all, without following junctions, and
 * only then let Git remove the metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly allowUntracked?: boolean;
  readonly keepIgnored?: boolean;
  /** Tries again though the worktree holds changes: they are the caller's own copies. */
  readonly retryChanged?: boolean;
  /** The `worktreeIdentity` of the one to remove. Any other there, or a null, is left alone. */
  readonly identity?: string | null;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Deleting through a symlink would only unlink the alias and leave the checkout.
  const worktreePath = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => input.worktreePath));
  const gitFile = path.join(worktreePath, ".git");
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    removalRefusal(input.operation, input.cwd, message, cause);
  const isExpected =
    input.identity === undefined
      ? Effect.succeed(true)
      : worktreeIdentity(input.worktreePath).pipe(
          Effect.map((found) => found !== null && found === input.identity),
        );
  const replaced = refuse(`'${input.worktreePath}' is not the working tree to remove`);
  if (!(yield* isExpected)) return yield* replaced;
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    yield* refuseLockedWorktree({ ...input, adminDir });
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked = yield* fileSystem.stat(gitFile).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
  if (!linked) {
    return yield* input.run(
      [
        // Git's own check honors status.showUntrackedFiles=no and would delete untracked files.
        "-c",
        "status.showUntrackedFiles=normal",
        "worktree",
        "remove",
        ...(input.force ? ["--force"] : []),
        "--",
        worktreePath,
      ],
      input.cwd,
    );
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  // `safe.bareRepository=explicit` refuses to discover a bare repository from its own folder,
  // so the common directory comes from the worktree, and `cwd` only has to be or discover it.
  const commonDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (!(yield* samePath(input.cwd, commonDir))) {
    const cwdCommonDir = path.resolve(
      input.cwd,
      (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
    );
    if (!(yield* samePath(cwdCommonDir, commonDir))) return yield* notAWorktree;
  }
  if (
    !(yield* pointsBackTo(adminDir, worktreePath)) ||
    !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees")))
  )
    return yield* notAWorktree;
  // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
  const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
  // The commit, changes and ignored files a retry must find unchanged. Null when it holds changes,
  // forced or not: an edit to a file that already differs would not show.
  const unchangedState = gitOutput(
    worktreePath,
    [
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      // Not the files in an ignored folder, such as `node_modules`.
      "--ignored=matching",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    boundEnv,
  ).pipe(
    Effect.map((status) =>
      input.retryChanged === true ||
      status.split("\n").every(
        (line) =>
          // A deleted file, or a nested worktree removed before this one, leaves nothing to lose.
          /^(?:$|# |1 [.D]{2} )/.test(line) ||
          (input.keepIgnored !== true && line.startsWith("! ")) ||
          (input.allowUntracked === true && line.startsWith("? ")),
      )
        ? status
        : null,
    ),
    Effect.orElseSucceed(() => null),
  );
  // Moving the rest aside as well would leave the first removal's files behind for good.
  yield* refuseLockedWorktree({ ...input, adminDir });
  yield* undoStoppedRemoval(worktreePath, adminDir).pipe(
    Effect.mapError((cause) =>
      refuse(`failed to undo an earlier removal of '${worktreePath}'`, cause),
    ),
  );
  // Read before the checks below, so it does not delay the first attempt after them.
  // Windows refuses to move what another process, such as a virus scanner, has open for a moment.
  // Elsewhere the same errors are permissions, which waiting does not change.
  const before = (yield* HostProcess.isWindows) ? yield* unchangedState : null;
  yield* refuseLockedWorktree({ ...input, adminDir });
  if (!input.force) {
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* input.execute({
      operation: input.operation,
      cwd: worktreePath,
      args: [
        "status",
        "--porcelain",
        // Leave untracked files for the removal worker so a refusal or rollback keeps them.
        input.allowUntracked ? "--untracked-files=no" : "--untracked-files=normal",
        ...(input.keepIgnored === true ? ["--ignored=matching"] : []),
        "--ignore-submodules=none",
      ],
      maxOutputBytes: STATUS_CHECK_MAX_BYTES,
      appendTruncationMarker: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      env: boundEnv,
    });
    if (status.stdout !== "" || status.stdoutTruncated)
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  const retryUntil = (yield* Clock.currentTimeMillis) + IN_USE_RETRY_WINDOW_MS;
  let inUse: string | undefined;
  const folderFailure = yield* Effect.gen(function* () {
    if (inUse !== undefined) {
      const stop = (reason: string) => ({ cause: `${inUse}\nNot tried again: ${reason}` });
      if ((yield* unchangedState) !== before) return stop("the worktree changed");
      const lock = yield* refuseLockedWorktree({ ...input, adminDir }).pipe(Effect.result);
      if (Result.isFailure(lock)) return stop(lock.failure.detail);
      if ((yield* Clock.currentTimeMillis) > retryUntil) return stop("it took too long");
    }
    if (!(yield* isExpected)) return { cause: replaced };
    const failure = yield* removeFolder(worktreePath, adminDir).pipe(
      Effect.catch((cause) => Effect.succeed({ inUse: false as const, cause })),
      // Synchronous spawn throws (such as E2BIG) arrive as defects.
      Effect.catchDefect((cause) => Effect.succeed({ inUse: false as const, cause })),
    );
    if (!failure?.inUse || before === null || (yield* Clock.currentTimeMillis) > retryUntil)
      return failure;
    inUse = failure.cause;
    return yield* PlatformError.systemError({
      _tag: "Busy",
      module: "WorktreeRemoval",
      method: "removeFolder",
      pathOrDescriptor: worktreePath,
      description: failure.cause,
    });
  }).pipe(
    retryIndexPublish,
    Effect.catch((cause) => Effect.succeed({ cause })),
  );
  if (folderFailure !== undefined)
    return yield* refuse(`failed to delete '${worktreePath}'`, folderFailure.cause);
  // The folder is gone, so Git only drops the worktree's metadata. The caller's `cwd` may
  // have been inside it; the common Git directory survives, and is named explicitly
  // because `safe.bareRepository=explicit` refuses to discover it.
  return yield* input.run(
    [
      `--git-dir=${commonDir}`,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ],
    commonDir,
  );
}, Effect.scoped);
