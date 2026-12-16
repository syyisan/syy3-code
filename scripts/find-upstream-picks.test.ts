// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

it("finds SHA-256 picks and complete baseline hashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "upstream-picks-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const run = (sha: string) =>
    execFileSync(bash, [join(import.meta.dirname, "find-upstream-picks.sh"), sha], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    mkdirSync(join(dir, ".github/scripts"), { recursive: true });
    const baseline = "b".repeat(64);
    writeFileSync(join(dir, ".github/scripts/upstream-watch-baselines.json"), `"${baseline}"\n`);
    git("add", ".");
    git("commit", "-qm", "baseline");
    const sha = "a".repeat(64);
    git("commit", "--allow-empty", "-qm", `pick\n\n(cherry picked from commit ${sha})`);
    const commit = git("rev-parse", "HEAD").trim();
    expect(run(sha)).toContain(commit);
    expect(run(sha.slice(0, 12))).toContain(commit);
    const baselineResult = spawnSync(
      bash,
      [join(import.meta.dirname, "find-upstream-picks.sh"), baseline.slice(0, 12)],
      {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(baselineResult.status).toBe(0);
    expect(baselineResult.stderr).toContain(baseline);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
