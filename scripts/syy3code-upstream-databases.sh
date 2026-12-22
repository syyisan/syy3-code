#!/usr/bin/env bash
# Writes the empty database each upstream T3 Code release creates, as SQL, for
# apps/server/src/persistence/upstreamDatabases.integration.test.ts.
#
#   bash scripts/syy3code-upstream-databases.sh v0.1.15 [v0.1.16 ...]
#
# Each release runs its own migrations in a temporary worktree beside this one, against a new file
# in a temporary folder. No tag, ref, or real database is written, and no install script runs.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
remote=${UPSTREAM_REMOTE:-upstream}
out="$root/apps/server/src/persistence/testkit/upstreamDatabases"
[ $# -gt 0 ] || { echo "usage: $0 <upstream tag>..." >&2; exit 2; }

worktree=
work=$(mktemp -d)
cleanup() {
  if [ -n "$worktree" ]; then git -C "$root" worktree remove --force "$worktree" || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

create='
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { layerFromPath } from "./src/persistence/Sqlite.ts";
const database = layerFromPath(process.env.DATABASE).pipe(Layer.provide(NodeServices.layer));
await Effect.runPromise(Effect.scoped(Layer.build(database)));
'

dump='
import { DatabaseSync } from "node:sqlite";
const { DATABASE, TAG, COMMIT } = process.env;
const db = new DatabaseSync(DATABASE, { readOnly: true });
const schema = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all();
const virtual = schema.filter((row) => /^CREATE VIRTUAL TABLE/i.test(row.sql)).map((row) => row.name);
// SQLite creates its own tables, and FTS5 the ones behind each virtual table.
const own = schema.filter(
  (row) => !row.name.startsWith("sqlite_") && !virtual.some((name) => row.name.startsWith(`${name}_`) && row.type === "table"),
);
const quote = (name) => `"${name.replaceAll("\"", "\"\"")}"`;
const lines = [
  `-- The empty database upstream T3 Code ${TAG} (${COMMIT.slice(0, 10)}) creates.`,
  "-- Written by scripts/syy3code-upstream-databases.sh; do not edit.",
];
const rank = { table: 0, view: 1, index: 2, trigger: 3 };
for (const row of own.toSorted((a, b) => rank[a.type] - rank[b.type])) {
  // Byte for byte: some conditions hold a string literal with a space or tab at a line end.
  lines.push(`${row.sql};`);
  if (row.type !== "table" || virtual.includes(row.name)) continue;
  const table = quote(row.name);
  const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(row.name).map((column) => quote(column.name));
  const values = columns.map((column) => `quote(${column})`).join(", ");
  for (const { row: stored } of db.prepare(`SELECT concat_ws(\x27, \x27, ${values}) AS row FROM ${table} ORDER BY ${columns.join(", ")}`).all()) {
    // Every time in an empty database is when it was made; a fixed one keeps reruns identical.
    const fixed = stored
      .replace(/\x27\d{4}-\d\d-\d\dT[\d:.]+Z\x27/g, "\x272026-01-01T00:00:00.000Z\x27")
      .replace(/\x27\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\x27/g, "\x272026-01-01 00:00:00\x27");
    lines.push(`INSERT INTO ${table} VALUES (${fixed});`);
  }
}
const text = `${lines.join("\n")}\n`;
const copy = new DatabaseSync(":memory:");
copy.exec(text);
const written = new Map(copy.prepare("SELECT name, sql FROM sqlite_master").all().map((row) => [row.name, row.sql]));
for (const row of own) {
  if (written.get(row.name) !== row.sql) throw new Error(`${row.name} does not read back as ${TAG} stores it`);
}
process.stdout.write(text);
'

mkdir -p "$out"
for tag in "$@"; do
  git -C "$root" fetch --quiet --no-tags "$remote" "refs/tags/$tag"
  # Not FETCH_HEAD, which another run or session may move.
  commit=$(git -C "$root" ls-remote "$remote" "refs/tags/$tag" "refs/tags/$tag^{}" | tail -1 | cut -f1)
  worktree="$(dirname "$root")/upstream-database-$tag-$$"
  git -C "$root" worktree add --quiet --detach "$worktree" "$commit"
  # The install scripts would point the git hooks all worktrees share at this one.
  (cd "$worktree" && pnpm install --frozen-lockfile --ignore-scripts --filter '{./apps/server}...' >"$work/install.log" 2>&1) ||
    { tail -20 "$work/install.log" >&2; exit 1; }
  database="$work/$tag.sqlite"
  printf '%s' "$create" >"$worktree/apps/server/create-database.mjs"
  (cd "$worktree/apps/server" && HOME="$work" DATABASE="$database" node create-database.mjs >"$work/create.log" 2>&1) ||
    { tail -20 "$work/create.log" >&2; exit 1; }
  DATABASE="$database" TAG="$tag" COMMIT="$commit" node --input-type=module -e "$dump" >"$work/$tag.sql"
  mv "$work/$tag.sql" "$out/$tag.sql"
  git -C "$root" worktree remove --force "$worktree"
  worktree=
  echo "$out/$tag.sql"
done
