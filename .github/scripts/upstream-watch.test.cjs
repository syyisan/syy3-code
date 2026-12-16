const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

test("reports the missing upstream commits after the local history is squashed", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-watch-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = (subject) => {
    git("commit", "--quiet", "--allow-empty", "-m", subject);
    return git("rev-parse", "HEAD");
  };

  git("init", "--quiet", "--initial-branch=upstream");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  const base = commit("Upstream baseline");
  const imported = commit("Imported before migration");
  const picked = commit("Imported after migration");
  const missing = commit("Pending upstream change");
  git("switch", "--orphan", "main", "--quiet");
  commit("Squashed migration");
  commit(`Local import\n\n(cherry picked from commit ${picked})`);

  const repository = "example/upstream";
  const script = path.join(cwd, "upstream-watch.cjs");
  fs.copyFileSync(path.join(__dirname, "upstream-watch.cjs"), script);
  fs.writeFileSync(
    path.join(cwd, "upstream-watch-baselines.json"),
    JSON.stringify({ [repository]: { base, imported: [imported] } }),
  );
  const report = execFileSync(process.execPath, [script, `${repository}=upstream`], {
    cwd,
    encoding: "utf8",
  });

  assert.match(report, /1 commit\n/);
  assert.match(report, /Pending upstream change/);
  assert.ok(report.includes(`\`${base.slice(0, 10)}..${missing.slice(0, 10)}\``));
  assert.ok(report.includes(`- \`${missing.slice(0, 10)}\``));
  assert.doesNotMatch(report, /https:\/\/|\]\(/);
  assert.doesNotMatch(
    report,
    /Upstream baseline|Imported before migration|Imported after migration/,
  );
});
