// @effect-diagnostics nodeBuiltinImport:off - synchronous copies of repositories Git made once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { afterAll } from "vite-plus/test";

import type * as GitVcsDriver from "../GitVcsDriver.ts";

const templates = new Map<string, string>();
afterAll(() => {
  for (const directory of templates.values()) {
    NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
  }
  templates.clear();
});

/** A directory `build` fills once per test file, for tests to copy and never to write to. */
export const gitTemplate = (key: string, build: (directory: string) => void): string => {
  const existing = templates.get(key);
  if (existing !== undefined) return existing;
  const directory = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-fixture-template-")),
  );
  templates.set(key, directory);
  build(directory);
  return directory;
};

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

const copyInto = (source: string, target: string) => {
  if (NodeFS.existsSync(target) && NodeFS.readdirSync(target).length > 0) {
    throw new Error(`A fixture repository needs an empty folder: ${target}`);
  }
  NodeFS.cpSync(source, target, { recursive: true });
};

/**
 * Runs setup Git through the driver and puts what Git printed in the error: the driver's own
 * GitCommandError keeps only its length, which leaves a CI failure unexplained.
 */
export const fixtureGit =
  (driver: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute">, operation: string) =>
  (cwd: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation, cwd, args, allowNonZeroExit: true }).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) =>
          new GitCommandError({
            operation,
            command: "git",
            cwd,
            exitCode: result.exitCode,
            detail: `git ${args.join(" ")} exited with ${result.exitCode}: ${result.stderr.trim()}`,
          }),
      ),
    );

/**
 * Adds a commit identity in one write in place. Each `git config` renames a new file over
 * .git/config, which Windows refuses while another process, such as a virus scanner, reads it.
 */
export const writeGitIdentity = (repository: string) =>
  NodeFS.appendFileSync(
    NodePath.join(repository, ".git", "config"),
    "[user]\n\tname = Test\n\temail = test@test.com\n",
  );

/** `git init -b main` with a commit identity in `directory`, which may hold files already. */
export const copyEmptyRepository = (directory: string) => {
  const template = gitTemplate("empty", (root) => {
    runGit(root, ["init", "-b", "main"]);
    writeGitIdentity(root);
  });
  copyInto(NodePath.join(template, ".git"), NodePath.join(directory, ".git"));
};

/** `git init --bare` in the empty `directory`. */
export const copyBareRepository = (directory: string) =>
  copyInto(
    gitTemplate("bare", (root) => void runGit(root, ["init", "--bare"])),
    directory,
  );

/** The origin URL a template holds until `pointOriginAt` replaces it in the copy. */
export const REMOTE_URL = "@remote@";

export const pointOriginAt = (repository: string, remote: string) => {
  const path = NodePath.join(repository, ".git", "config");
  const url = `"${remote.replaceAll("\\", "\\\\")}"`;
  NodeFS.writeFileSync(
    path,
    NodeFS.readFileSync(path, "utf8").replace(REMOTE_URL, () => url),
  );
};

/**
 * Copies a repository whose one commit is pushed to the bare `origin` at `remote`. `seed` holds
 * that commit; with `updater`, a clone there has pushed remote.txt since, so `cwd` is one behind.
 */
export const copyRepositoryWithRemote = (input: {
  readonly seed: string;
  readonly cwd: string;
  readonly remote: string;
  readonly updater?: string;
}) => {
  const pushed = gitTemplate("pushed", (root) => {
    const cwd = NodePath.join(root, "cwd");
    const remote = NodePath.join(root, "remote");
    copyInto(input.seed, cwd);
    copyBareRepository(remote);
    runGit(cwd, ["remote", "add", "origin", remote]);
    runGit(cwd, ["push", "-u", "origin", "HEAD"]);
    runGit(cwd, ["remote", "set-url", "origin", REMOTE_URL]);
  });
  let template = pushed;
  if (input.updater !== undefined) {
    template = gitTemplate("behind", (root) => {
      copyInto(pushed, root);
      const updater = NodePath.join(root, "updater");
      runGit(root, ["clone", "-q", NodePath.join(root, "remote"), updater]);
      writeGitIdentity(updater);
      NodeFS.writeFileSync(NodePath.join(updater, "remote.txt"), "remote\n");
      runGit(updater, ["add", "remote.txt"]);
      runGit(updater, ["commit", "-m", "remote commit"]);
      runGit(updater, ["push", "origin", "HEAD"]);
      runGit(updater, ["remote", "set-url", "origin", REMOTE_URL]);
    });
    copyInto(NodePath.join(template, "updater"), input.updater);
    pointOriginAt(input.updater, input.remote);
  }
  copyInto(NodePath.join(template, "cwd"), input.cwd);
  copyInto(NodePath.join(template, "remote"), input.remote);
  pointOriginAt(input.cwd, input.remote);
};
