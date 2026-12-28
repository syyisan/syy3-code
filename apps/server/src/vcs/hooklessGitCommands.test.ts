// @effect-diagnostics nodeBuiltinImport:off - runs Git directly to read its own process trace.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { startsNoHooks } from "./hooklessGitCommands.ts";

const HOOKLESS = [
  ["version"],
  ["config", "--list", "-z"],
  ["config", "--get", "branch.topic.remote"],
  ["config", "--null", "--get-regexp", "^branch\\."],
  ["config", "--includes", "--null", "--show-scope", "--get-regexp", "^ssh\\.variant$"],
  ["remote"],
  ["remote", "get-url", "--", "origin"],
  ["remote", "get-url", "--push", "--", "origin"],
  ["symbolic-ref", "--quiet", "HEAD"],
  ["rev-parse", "--git-common-dir", "--show-toplevel", "--absolute-git-dir"],
  ["rev-parse", "--path-format=absolute", "--git-path", "index", "--git-common-dir"],
  ["rev-parse", "--show-prefix"],
  ["rev-parse", "HEAD"],
  ["rev-parse", "--symbolic-full-name", "HEAD"],
  ["rev-parse", "--symbolic-full-name", "topic@{upstream}", "refs/remotes/origin/HEAD"],
  ["rev-parse", "--symbolic-full-name", "missing@{upstream}"],
  ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "refs/remotes/origin/HEAD"],
  ["rev-parse", "--verify", "--quiet", "refs/heads/absent"],
  ["rev-parse", "--verify", "--quiet", "refs/heads/missing"],
] as const;

const MAY_START_HOOKS = [
  [],
  ["status"],
  ["diff", "--cached"],
  ["ls-files"],
  ["push", "origin", "HEAD"],
  ["fetch", "origin"],
  ["show-ref", "--verify", "--quiet", "refs/heads/absent"],
  ["for-each-ref", "refs/heads"],
  ["merge-base", "HEAD", "refs/heads/absent"],
  ["commit", "-m", "x"],
  ["checkout", "main"],
  ["update-ref", "refs/heads/x", "HEAD"],
  ["worktree", "list"],
  ["branch", "--list"],
  ["cat-file", "-p", "HEAD"],
  ["log", "-1"],
  ["rev-list", "HEAD"],
  ["version", "--build-options"],
  ["-c", "core.fsmonitor=x", "config", "--list"],
  ["--git-dir=.git", "remote"],
  ["--git-dir"],
  ["--git-dir", ".git"],
  ["config", "user.name", "Test"],
  ["config", "--get", "user.name", "Test"],
  ["config", "--get", "--default"],
  ["config", "--edit"],
  ["config", "--list", "--edit"],
  ["config", "--unset", "--get", "user.name"],
  ["config", "list"],
  ["remote", "-v"],
  ["remote", "update"],
  ["remote", "add", "-f", "other", "url"],
  ["remote", "set-head", "origin", "main"],
  ["remote", "get-url", "origin"],
  ["remote", "get-url", "--", "origin", "other"],
  ["symbolic-ref", "HEAD", "refs/heads/main"],
  ["symbolic-ref", "--quiet", "HEAD", "refs/heads/main"],
  ["symbolic-ref", "--delete", "HEAD"],
  ["rev-parse"],
  ["rev-parse", "--verify"],
  ["rev-parse", "--git-path"],
  ["rev-parse", "--git-common-dir", "HEAD"],
  ["rev-parse", "--short", "HEAD"],
  ["rev-parse", "main"],
  ["rev-parse", "deadbeef"],
  ["rev-parse", "HEAD~1"],
  ["rev-parse", "HEAD:file.txt"],
  ["rev-parse", "refs/heads/absent^{commit}"],
  ["rev-parse", "refs/heads/main..refs/heads/absent"],
  ["rev-parse", "refs/heads/v1-2-gdeadbee"],
  ["rev-parse", "main..topic@{upstream}"],
  ["rev-parse", "@{upstream}"],
  ["rev-parse", "topic@{push}"],
  ["rev-parse", "refs/stash"],
] as const;

describe("startsNoHooks", () => {
  let root = "";
  let clone = "";
  const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
    NodeChildProcess.spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  const setUp = (cwd: string, args: ReadonlyArray<string>) => {
    const result = git(cwd, args);
    expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
    return result.stdout.trim();
  };

  // A partial clone with a branch at a commit it lacks: looking that commit up starts a fetch.
  beforeAll(() => {
    root = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hookless-git-")),
    );
    const source = NodePath.join(root, "source");
    clone = NodePath.join(root, "clone");
    NodeFS.mkdirSync(source);
    setUp(source, ["init", "--initial-branch=main"]);
    for (const [key, value] of [
      ["user.name", "Test"],
      ["user.email", "test@test.com"],
      ["uploadpack.allowFilter", "true"],
      ["uploadpack.allowAnySHA1InWant", "true"],
    ] as const) {
      setUp(source, ["config", key, value]);
    }
    setUp(source, ["commit", "--allow-empty", "-m", "first"]);
    setUp(source, ["branch", "topic"]);
    const url = `file://${source.startsWith("/") ? "" : "/"}${source.replaceAll("\\", "/")}`;
    setUp(root, ["clone", "--filter=blob:none", "--branch=topic", url, clone]);
    setUp(source, ["commit", "--allow-empty", "-m", "second"]);
    NodeFS.writeFileSync(
      NodePath.join(clone, ".git", "refs", "heads", "absent"),
      `${setUp(source, ["rev-parse", "HEAD"])}\n`,
    );
    setUp(clone, ["config", "core.fsmonitor", "a-program-to-start"]);
    setUp(clone, ["config", "core.pager", "a-program-to-start"]);
  });
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

  const startsPrograms = (args: ReadonlyArray<string>) => {
    const trace = NodePath.join(root, "trace");
    NodeFS.rmSync(trace, { force: true });
    git(clone, args, { GIT_TRACE2_EVENT: trace });
    const events = NodeFS.readFileSync(trace, "utf8");
    expect(events).toContain('"event":"exit"');
    return /"event":"(?:child_start|exec)"/.test(events);
  };

  it.each(HOOKLESS.map((args) => ({ args })))(
    "knows Git starts no program for $args",
    ({ args }) => {
      expect(startsNoHooks(args)).toBe(true);
      expect(startsNoHooks(["--git-dir", NodePath.join(clone, ".git"), ...args])).toBe(true);
      expect(startsPrograms(args)).toBe(false);
    },
  );

  it("sees the programs that a lookup of a missing commit starts", () => {
    expect(startsPrograms(["rev-parse", "--verify", "refs/heads/absent^{commit}"])).toBe(true);
  });

  it.each(MAY_START_HOOKS.map((args) => ({ args })))("answers no for $args", ({ args }) => {
    expect(startsNoHooks(args)).toBe(false);
  });
});
