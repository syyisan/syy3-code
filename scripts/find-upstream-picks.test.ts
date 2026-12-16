// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it("finds SHA-256 picks and complete baseline hashes", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-picks-"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const bash =
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Choose the locally installed Git Bash on Windows.
    NodeOS.platform() === "win32"
      ? NodePath.resolve(git("--exec-path").trim(), "../../../bin/bash.exe")
      : "bash";
  const run = (sha: string) =>
    NodeChildProcess.execFileSync(
      bash,
      [NodePath.join(import.meta.dirname, "find-upstream-picks.sh"), sha],
      {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    NodeFS.mkdirSync(NodePath.join(dir, ".github/scripts"), { recursive: true });
    const baseline = "b".repeat(64);
    NodeFS.writeFileSync(
      NodePath.join(dir, ".github/scripts/upstream-watch-baselines.json"),
      `"${baseline}"\n`,
    );
    git("add", ".");
    git("commit", "-qm", "baseline");
    const sha = "a".repeat(64);
    git("commit", "--allow-empty", "-qm", `pick\n\n(cherry picked from commit ${sha})`);
    const commit = git("rev-parse", "HEAD").trim();
    expect(run(sha)).toContain(commit);
    expect(run(sha.slice(0, 12))).toContain(commit);
    const baselineResult = NodeChildProcess.spawnSync(
      bash,
      [NodePath.join(import.meta.dirname, "find-upstream-picks.sh"), baseline.slice(0, 12)],
      {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(baselineResult.status).toBe(0);
    expect(baselineResult.stderr).toContain(baseline);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
