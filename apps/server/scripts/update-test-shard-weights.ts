// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a one-off maintenance script with
// no Effect runtime; it only runs gh and reads and writes one file.
//
//   node apps/server/scripts/update-test-shard-weights.ts <run id>...
//
// Reads each test file's time from the logs of finished "CI" (Linux) and "Windows PR tests" runs
// and writes the median of the runs. A platform with no run given keeps its weights.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import currentWeights from "../src/testUtils/shardWeights.json" with { type: "json" };

const MIN_RECORDED_SECONDS = 0.5;
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const SERVER_JOB = /^(\d+) (Windows test server|Test Server) \d+$/gm;
// "✓ src/a.test.ts (12 tests | 1 skipped) 345ms"
const FILE_RESULT = /[✓❯] (\S+\.(?:test|spec)\.tsx?) \(\d+ tests?[^)]*\) ([\d.]+)(ms|s)\b/;

const runs = process.argv.slice(2);
if (runs.length === 0 || !runs.every((run) => /^\d+$/.test(run))) {
  console.error("Usage: node apps/server/scripts/update-test-shard-weights.ts <run id>...");
  process.exit(1);
}

const serverDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const times = { linux: new Map<string, number[]>(), win32: new Map<string, number[]>() };
const gh = (...args: string[]) =>
  NodeChildProcess.execFileSync("gh", args, {
    cwd: serverDir,
    encoding: "utf8",
    maxBuffer: 1024 ** 3,
    stdio: ["ignore", "pipe", "inherit"],
  });
const actions = "repos/{owner}/{repo}/actions";
for (const run of runs) {
  // `gh run view --log` leaves out some jobs of a run, so read each job's own log.
  const jobs = gh(
    "api",
    `${actions}/runs/${run}/jobs?per_page=100`,
    "--jq",
    '.jobs[] | select(.conclusion == "success") | "\\(.id) \\(.name)"',
  );
  for (const [, id, name] of jobs.matchAll(SERVER_JOB)) {
    const platform = times[name === "Test Server" ? "linux" : "win32"];
    for (const line of gh("api", `${actions}/jobs/${id}/logs`).split("\n")) {
      const [, file, time, unit] = FILE_RESULT.exec(line.replace(ANSI_ESCAPE, "")) ?? [];
      // A renamed or deleted file still shows in an older run.
      if (!file || !NodeFS.existsSync(NodePath.join(serverDir, file))) continue;
      const seconds = Number(time) * (unit === "ms" ? 0.001 : 1);
      platform.set(file, [...(platform.get(file) ?? []), seconds]);
    }
  }
}

const weightsOf = (files: ReadonlyMap<string, ReadonlyArray<number>>) =>
  Object.fromEntries(
    Array.from(files, ([file, seconds]) => {
      const median = seconds.toSorted((a, b) => a - b)[Math.floor(seconds.length / 2)]!;
      return [file, Math.round(median * 10) / 10] as const;
    })
      .filter(([, seconds]) => seconds >= MIN_RECORDED_SECONDS)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
for (const [platform, files] of Object.entries(times)) {
  console.log(`${platform}: ${files.size} test files read`);
}
NodeFS.writeFileSync(
  NodePath.join(serverDir, "src/testUtils/shardWeights.json"),
  `${JSON.stringify(
    {
      linux: times.linux.size > 0 ? weightsOf(times.linux) : currentWeights.linux,
      win32: times.win32.size > 0 ? weightsOf(times.win32) : currentWeights.win32,
    },
    null,
    2,
  )}\n`,
);
