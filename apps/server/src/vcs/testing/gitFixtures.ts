// @effect-diagnostics nodeBuiltinImport:off - synchronous file copies stand in for Git setup commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll } from "vite-plus/test";

// Starting Git costs about 30 ms on Windows, and these suites start it thousands of times. The
// setup commands here only create or read a few known files, so tests do that directly. Anything
// unusual returns null and goes to real Git, and nothing here changes a shared template.

const templates = new Map<string, string>();
afterAll(() => {
  for (const directory of templates.values()) {
    NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
  }
  templates.clear();
});

/** A directory `build` filled once in this file, for tests to copy and never to write to. */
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

export const isEmptyDirectory = (directory: string): boolean =>
  !NodeFS.existsSync(directory) || NodeFS.readdirSync(directory).length === 0;

const isFile = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isDirectory = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const readText = (path: string) => NodeFS.readFileSync(path, "utf8");

const configString = (value: string) =>
  `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")}"`;

/** The Git directory `cwd` is the top level of, and the one its worktrees share. */
const findGitDirectory = (cwd: string): { own: string; common: string } | null => {
  const dotGit = NodePath.join(cwd, ".git");
  if (isDirectory(dotGit)) return { own: dotGit, common: dotGit };
  if (isFile(dotGit)) {
    const target = /^gitdir: (.+)$/m.exec(readText(dotGit))?.[1];
    if (target === undefined) return null;
    const own = NodePath.resolve(cwd, target);
    const commonPath = NodePath.join(own, "commondir");
    if (!isFile(commonPath)) return null;
    return { own, common: NodePath.resolve(own, readText(commonPath).trim()) };
  }
  const isBare = isFile(NodePath.join(cwd, "HEAD")) && isDirectory(NodePath.join(cwd, "objects"));
  return isBare ? { own: cwd, common: cwd } : null;
};

const appendConfig = (cwd: string, isTaken: (config: string) => boolean, lines: string) => {
  const directory = findGitDirectory(cwd);
  // Git's own rules decide what a linked worktree, a held lock or a repeated key does.
  if (directory === null || directory.own !== directory.common) return null;
  const path = NodePath.join(directory.common, "config");
  if (!isFile(path) || NodeFS.existsSync(`${path}.lock`)) return null;
  const config = readText(path);
  if (isTaken(config)) return null;
  NodeFS.appendFileSync(path, `${config.endsWith("\n") ? "" : "\n"}${lines}`);
  return "";
};

const setConfig = (cwd: string, key: string, value: string) => {
  const parts = /^([a-z][a-z0-9-]*)(?:\.(.+))?\.([a-z][a-z0-9-]*)$/i.exec(key);
  if (parts === null || key.includes("\n")) return null;
  const [, section, subsection, name] = parts;
  const header =
    subsection === undefined
      ? `[${section}]`
      : `[${section} "${subsection.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
  return appendConfig(
    cwd,
    (config) => new RegExp(`(^|\\])\\s*${name}\\s*(=|$)`, "im").test(config),
    `${header}\n\t${name} = ${configString(value)}\n`,
  );
};

const addRemote = (cwd: string, name: string, url: string) => {
  if (!/^\w[\w-]*(\/\w[\w-]*)*$/.test(name)) return null;
  return appendConfig(
    cwd,
    (config) =>
      [...config.matchAll(/^\s*\[remote "([^"]+)"\]/gim)].some(
        ([, other]) =>
          other === name || other!.startsWith(`${name}/`) || name.startsWith(`${other}/`),
      ),
    `[remote "${name}"]\n\turl = ${configString(url)}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`,
  );
};

const INIT_FLAGS = new Set(["--quiet", "--bare", "--initial-branch=main"]);

const initRepository = (cwd: string, args: ReadonlyArray<string>) => {
  const flags = args.filter((arg) => INIT_FLAGS.has(arg));
  const [target = ".", ...rest] = args.slice(1).filter((arg) => !INIT_FLAGS.has(arg));
  const directory = NodePath.resolve(cwd, target);
  if (rest.length > 0 || target.startsWith("-") || !NodeFS.existsSync(cwd)) return null;
  if (!isEmptyDirectory(directory)) return null;
  const template = gitTemplate(`init ${flags.join(" ")}`, (path) => {
    runGit(path, ["init", ...flags]);
    dropSampleHooks(flags.includes("--bare") ? path : NodePath.join(path, ".git"));
  });
  NodeFS.cpSync(template, directory, { recursive: true });
  return "";
};

const readRef = (cwd: string, ref: string) => {
  const directory = findGitDirectory(cwd);
  if (directory === null) return null;
  let name = ref;
  if (ref === "HEAD") {
    const head = readText(NodePath.join(directory.own, "HEAD")).trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return head;
    if (!head.startsWith("ref: refs/heads/")) return null;
    name = head.slice("ref: ".length);
  }
  const path = NodePath.join(directory.common, name);
  // A packed or symbolic ref, or a reftable, is Git's to resolve.
  const value = isFile(path) ? readText(path).trim() : "";
  return /^[0-9a-f]{40,64}$/.test(value) ? value : null;
};

/** The output of a setup command done without starting Git, or null when Git has to run it. */
export const tryWithoutGit = (cwd: string, args: ReadonlyArray<string>): string | null => {
  const [command, first, second, third] = args;
  if (command === "init") return initRepository(cwd, args);
  if (command === "config" && args.length === 3 && !first!.startsWith("-")) {
    return setConfig(cwd, first!, second!);
  }
  if (command === "branch" && args.length === 3 && first === "-M") {
    const directory = findGitDirectory(cwd);
    const head = directory && readText(NodePath.join(directory.own, "HEAD")).trim();
    return head === `ref: refs/heads/${second}` && readRef(cwd, "HEAD") !== null ? "" : null;
  }
  if (command === "remote" && args.length === 4 && first === "add") {
    return addRemote(cwd, second!, third!);
  }
  if (
    command === "rev-parse" &&
    args.length === 2 &&
    /^(HEAD|refs\/(heads|remotes|tags)\/[\w-]+(\/[\w-]+)*)$/.test(first!)
  ) {
    return readRef(cwd, first!);
  }
  return null;
};

/** Sample hooks do nothing and are most of the files a copy would write. */
const dropSampleHooks = (gitDirectory: string) => {
  const hooks = NodePath.join(gitDirectory, "hooks");
  if (!isDirectory(hooks)) return;
  for (const name of NodeFS.readdirSync(hooks)) {
    if (name.endsWith(".sample")) NodeFS.rmSync(NodePath.join(hooks, name));
  }
};

export const REMOTE_URL = "@remote@";

/** Replaces the `REMOTE_URL` a template's origin was given. */
export const pointOriginAt = (repository: string, remote: string) => {
  const path = NodePath.join(repository, ".git", "config");
  NodeFS.writeFileSync(
    path,
    readText(path).replace(REMOTE_URL, () => configString(remote)),
  );
};

const buildWithRemote = (root: string) => {
  const [cwd, remote] = [NodePath.join(root, "cwd"), NodePath.join(root, "remote")];
  runGit(root, ["init", "--bare", remote]);
  dropSampleHooks(remote);
  dropSampleHooks(NodePath.join(cwd, ".git"));
  runGit(cwd, ["remote", "add", "origin", remote]);
  runGit(cwd, ["push", "-u", "origin", "HEAD"]);
};

/**
 * Copies a repository whose one commit is pushed to the bare `origin` at `remote`. `seed` creates
 * that commit; with `updater`, a clone there has pushed remote.txt since, so `cwd` is one behind.
 */
export const copyRepositoryWithRemote = (input: {
  readonly seed: string;
  readonly cwd: string;
  readonly remote: string;
  readonly updater?: string;
}) => {
  const pushed = gitTemplate("pushed", (root) => {
    NodeFS.cpSync(input.seed, NodePath.join(root, "cwd"), { recursive: true });
    buildWithRemote(root);
    runGit(NodePath.join(root, "cwd"), ["remote", "set-url", "origin", REMOTE_URL]);
  });
  let template = pushed;
  if (input.updater !== undefined) {
    template = gitTemplate("behind", (root) => {
      NodeFS.cpSync(pushed, root, { recursive: true });
      const remote = NodePath.join(root, "remote");
      const updater = NodePath.join(root, "updater");
      runGit(root, ["clone", "-q", remote, updater]);
      dropSampleHooks(NodePath.join(updater, ".git"));
      runGit(updater, ["config", "user.email", "test@test.com"]);
      runGit(updater, ["config", "user.name", "Test"]);
      NodeFS.writeFileSync(NodePath.join(updater, "remote.txt"), "remote\n");
      runGit(updater, ["add", "remote.txt"]);
      runGit(updater, ["commit", "-m", "remote commit"]);
      runGit(updater, ["push", "origin", "HEAD"]);
      runGit(updater, ["remote", "set-url", "origin", REMOTE_URL]);
    });
    NodeFS.cpSync(NodePath.join(template, "updater"), input.updater, { recursive: true });
    pointOriginAt(input.updater, input.remote);
  }
  NodeFS.cpSync(NodePath.join(template, "cwd"), input.cwd, { recursive: true });
  NodeFS.cpSync(NodePath.join(template, "remote"), input.remote, { recursive: true });
  pointOriginAt(input.cwd, input.remote);
};
