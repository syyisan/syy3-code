// @effect-diagnostics nodeBuiltinImport:off - synchronous copies of repositories Git made once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll } from "vite-plus/test";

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
      runGit(updater, ["config", "user.email", "test@test.com"]);
      runGit(updater, ["config", "user.name", "Test"]);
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
