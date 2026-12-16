// Reads commit objects only, so a `--filter=tree:0` clone is enough.
//
//   node .github/scripts/upstream-watch.cjs <owner>/<repo>=<ref> ...
const { execFileSync } = require("node:child_process");
const baselines = require("./upstream-watch-baselines.json");

const LIMIT = 50;

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

const log = (format, ...args) =>
  git("log", `--format=${format}`, ...args)
    .split("\n")
    .filter(Boolean);

// Commits taken with `git cherry-pick -x` name their source.
const picked = new Set(
  Array.from(
    git("log", "--format=%B", "--grep=cherry picked from commit", "HEAD").matchAll(
      /\(cherry picked from commit ([0-9a-f]{40})\)/g,
    ),
    (match) => match[1],
  ),
);

// Upstream subjects mention people and issue numbers; a code span keeps GitHub from linking them.
const code = (text) => `\`${text.replaceAll("`", "'").slice(0, 200)}\``;

function section(argument) {
  const [repository, ref] = argument.split("=");
  if (!ref || !Object.hasOwn(baselines, repository)) {
    throw new Error(`No upstream baseline or ref for ${argument}.`);
  }
  const { base, imported } = baselines[repository];
  const recorded = new Set(imported);
  const tip = git("rev-parse", "--verify", `${ref}^{commit}`).trim();
  if (git("rev-list", "--max-count=1", `${tip}..${base}`).trim()) {
    throw new Error(`Recorded baseline ${base} is not in the history of ${ref}.`);
  }
  // A cherry-pick without -x keeps the author date and subject, even after resolving conflicts.
  const ours = new Set(log("%at %s", "--no-merges", `${tip}..HEAD`));
  const missing = log("%H%x00%cs%x00%at %s%x00%s", "--no-merges", `${base}..${tip}`, "^HEAD")
    .map((line) => {
      const [sha, date, key, subject] = line.split("\0");
      return { sha, date, key, subject };
    })
    .filter(({ sha, key }) => !recorded.has(sha) && !picked.has(sha) && !ours.has(key));

  const url = `https://github.com/${repository}`;
  const lines = [
    `## ${code(repository)}: ${missing.length} commit${missing.length === 1 ? "" : "s"}`,
    "",
  ];
  if (missing.length === 0) return [...lines, "Nothing new."].join("\n");
  for (const { sha, date, subject } of missing.slice(0, LIMIT)) {
    lines.push(`- [${sha.slice(0, 10)}](${url}/commit/${sha}) ${date} ${code(subject)}`);
  }
  const older = missing.length - LIMIT;
  lines.push(
    "",
    `${older > 0 ? `${older} older commits are not listed. ` : ""}[All changes since the recorded baseline](${url}/compare/${base}...${tip})`,
  );
  return lines.join("\n");
}

const upstreams = process.argv.slice(2);
if (upstreams.length === 0) throw new Error("Name at least one <owner>/<repo>=<ref>.");

console.log(
  [
    "Upstream commits after each recorded baseline, newest first. The report omits merges, imports recorded before the history was squashed, and commits already in this repository by SHA, cherry-pick trailer, or matching author date and subject.",
    "",
    `Updated ${new Date().toISOString().slice(0, 10)} against \`${git("rev-parse", "--short=10", "HEAD").trim()}\`. This issue is rewritten every week.`,
    "",
    upstreams.map(section).join("\n\n"),
  ].join("\n"),
);
