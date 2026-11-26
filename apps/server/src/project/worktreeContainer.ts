import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { agentPathLeadsToForeignShare } from "../workspace/foreignShareLinks.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const parseGitfileTarget = (contents: string): string | undefined => {
  const firstLine = contents.split(/\r?\n/u, 1)[0] ?? "";
  if (!firstLine.startsWith("gitdir:")) return undefined;
  const target = firstLine.slice("gitdir:".length).trim();
  return target === "" ? undefined : target;
};

/**
 * The Git directory a repository shares with its worktrees, as its own files name it. They are
 * followed wherever they lead, so a repository only found in a project is checked before.
 */
export const commonGitDirectory = Effect.fn("commonGitDirectory")(function* (
  repositoryPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const own = path.join(repositoryPath, ".git");
  const target = parseGitfileTarget(yield* read(own));
  if (target === undefined) return own;
  const gitDirectory = path.resolve(repositoryPath, target);
  return path.resolve(gitDirectory, (yield* read(path.join(gitDirectory, "commondir"))).trim());
});

/**
 * The Git directory a folder uses, or the one that shares, when it is on a share none of `folders`
 * is on. The folder and its `.git` entry must already be known not to be.
 */
export const gitDirectoryOnForeignShare = Effect.fnUntraced(function* (
  folder: string,
  folders: ReadonlyArray<string>,
) {
  if ((yield* HostProcess.Platform) !== "win32") return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  // Git resolves a relative target from where the folder really is.
  const root = yield* fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
  const own = path.join(root, ".git");
  // Git follows a `commondir` in a plain `.git` directory too.
  const gitDirectory = path.resolve(root, parseGitfileTarget(yield* read(own)) ?? own);
  const commonFile = path.join(gitDirectory, "commondir");
  if (yield* agentPathLeadsToForeignShare({ target: commonFile, folders })) return commonFile;
  const common = (yield* read(commonFile)).trim();
  if (common === "") return undefined;
  const shared = path.resolve(gitDirectory, common);
  return (yield* agentPathLeadsToForeignShare({ target: shared, folders })) ? shared : undefined;
});

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry !== "");

/**
 * Whether a folder only holds a repository's metadata and worktrees: its `.git` file points at
 * metadata inside it, a linked worktree lives inside it, and either the repository is bare or it
 * has commits but no index. A checkout whose tracked files are all deleted keeps its index, and a
 * fresh one has no commit. Anything this cannot establish answers false.
 */
export const makeIsWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
  };

  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  return Effect.fn("ProjectService.isWorktreeContainer")(function* (workspaceRoot: string) {
    // A `.git` directory is an ordinary checkout, so only a gitfile costs any Git process.
    const gitfileTarget = yield* fileSystem.readFileString(path.join(workspaceRoot, ".git")).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (gitfileTarget === undefined) return false;
    const root = yield* realPath(workspaceRoot);
    const gitDir = yield* realPath(path.resolve(workspaceRoot, gitfileTarget));
    if (root._tag === "None" || gitDir._tag === "None") return false;
    if (!isInside(root.value, gitDir.value)) return false;

    const git = (args: ReadonlyArray<string>) =>
      processRunner
        .run({
          command: "git",
          args: ["-C", workspaceRoot, ...args],
          env,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
          Effect.orElseSucceed(() => null),
        );

    // Initializing Git in a bare container clears core.bare, so it is refused while still bare.
    const isBare = yield* git(["rev-parse", "--is-bare-repository"]);
    if (isBare === null) return false;
    if (isBare.trim() !== "true") {
      const hasCommit = yield* git(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"]);
      if (hasCommit === null) return false;
      const hasIndex = yield* fileSystem
        .exists(path.join(gitDir.value, "index"))
        .pipe(Effect.orElseSucceed(() => true));
      if (hasIndex) return false;
    }

    // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
    const worktrees =
      (yield* git(["worktree", "list", "--porcelain", "-z"])) ??
      (yield* git(["worktree", "list", "--porcelain"]))?.replaceAll("\n", "\0") ??
      null;
    if (worktrees === null) return false;
    // The first entry is the main worktree, which Git reports as the metadata directory here.
    const linkedWorktreePaths = splitNul(worktrees)
      .filter((field) => field.startsWith("worktree "))
      .slice(1)
      .map((field) => field.slice("worktree ".length));
    for (const worktreePath of linkedWorktreePaths) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && isInside(root.value, worktree.value)) return true;
    }
    return false;
  });
});
