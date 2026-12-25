// @effect-diagnostics nodeBuiltinImport:off - These tests need real links and SQLite files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { migrationManifest } from "./databaseMigrationHistory.ts";
import { findUpstreamHome, isUpstreamStateDir } from "./upstreamHome.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- chosen when the suite is defined
const isWindows = process.platform === "win32";

let home: string;
const open: Array<NodeSqlite.DatabaseSync> = [];

beforeEach(() => {
  home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-home-test-")),
  );
});
afterEach(() => {
  for (const database of open.splice(0)) database.close();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const at = (...names: ReadonlyArray<string>) => NodePath.join(home, ...names);
const find = (
  baseDir: string,
  options: { readonly platform?: NodeJS.Platform; readonly state?: string } = {},
) =>
  findUpstreamHome({
    baseDir,
    stateDir: NodePath.join(baseDir, options.state ?? "userdata"),
    homeDirectory: home,
    platform: options.platform ?? "linux",
  });

const shared = migrationManifest.filter(([id]) => id <= 80);
const upstreamHistory = [...shared, [81, "ProjectionMessageSearchText"] as const];
// M3 Code numbers these as this app does, and 1.2.0-rc.1 was this app's first release.
const m3History = migrationManifest.filter(([id]) => id <= 138);
const firstReleaseHistory = migrationManifest.filter(([id]) => id <= 154);
type History = ReadonlyArray<readonly [number, string]>;

function writeDatabase(stateDir: string, history: History, options: { log?: boolean } = {}) {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
  if (options.log) {
    database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    open.push(database);
  }
  database.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  const insert = database.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
  for (const [id, name] of history) insert.run(id, name);
  if (!options.log) database.close();
}

const snapshot = (directory: string) =>
  NodeFS.readdirSync(directory).map((name) => {
    const file = NodePath.join(directory, name);
    return [name, NodeFS.readFileSync(file, "base64"), NodeFS.statSync(file).mtimeMs];
  });

describe("findUpstreamHome", () => {
  it.each([".t3", ".m3"])("names ~/%s, with or without a database", (name) => {
    expect(find(at(name))).toBe(at(name));
    writeDatabase(at(name, "userdata"), upstreamHistory);
    expect(find(at(name))).toBe(at(name));
    expect(find(`${at(name)}/`)).toBe(at(name));
    expect(find(at(name, "userdata"))).toBe(at(name));
  });

  it.skipIf(isWindows)("follows links in either direction", () => {
    writeDatabase(at("disk", "t3", "userdata"), upstreamHistory);
    NodeFS.symlinkSync(at("disk", "t3"), at(".t3"));
    NodeFS.symlinkSync(at(".t3"), at(".syy3code"));
    NodeFS.mkdirSync(at("state-link"));
    NodeFS.symlinkSync(at(".t3", "userdata"), at("state-link", "userdata"));
    NodeFS.mkdirSync(at("file-link", "userdata"), { recursive: true });
    NodeFS.symlinkSync(
      at(".t3", "userdata", "statev2.sqlite"),
      at("file-link", "userdata", "statev2.sqlite"),
    );
    for (const name of ["disk/t3", ".syy3code", "state-link", "file-link"]) {
      expect(find(at(name)), name).toBe(at(".t3"));
    }
  });

  it("ignores letter case where the file system does", () => {
    expect(find(at(".T3"), { platform: "darwin" })).toBe(at(".t3"));
    expect(find(at(".T3"), { platform: "win32" })).toBe(at(".t3"));
  });

  it("allows other homes and a worktree's own .t3", () => {
    writeDatabase(at(".t3", "userdata"), upstreamHistory);
    const worktree = at(".t3", "worktrees", "app", "branch", ".t3");
    writeDatabase(NodePath.join(worktree, "userdata"), upstreamHistory);
    for (const baseDir of [at(".syy3code"), at("code", "app", ".t3"), worktree]) {
      expect(find(baseDir), baseDir).toBeUndefined();
    }
  });

  it("allows a ~/.t3 that syy3code already runs on, also while its history is only in the log", () => {
    writeDatabase(at(".t3", "userdata"), firstReleaseHistory);
    expect(find(at(".t3"))).toBeUndefined();
    writeDatabase(at(".m3", "userdata"), migrationManifest.slice(0, -5), { log: true });
    expect(find(at(".m3"))).toBeUndefined();
  });

  it("refuses a ~/.t3 that M3 Code runs on, also while its history is only in the log", () => {
    writeDatabase(at(".t3", "userdata"), m3History);
    expect(find(at(".t3"))).toBe(at(".t3"));
    writeDatabase(at(".m3", "userdata"), m3History, { log: true });
    expect(find(at(".m3"))).toBe(at(".m3"));
  });

  // Windows refuses to read an index another connection has locked.
  it.skipIf(isWindows)("changes nothing beside a running T3 Code", () => {
    const state = at(".t3", "userdata");
    writeDatabase(state, upstreamHistory, { log: true });
    const before = snapshot(state);
    expect(find(at(".t3"))).toBe(at(".t3"));
    expect(snapshot(state)).toEqual(before);
  });
});

describe("isUpstreamStateDir", () => {
  it("needs a migration only T3 Code or M3 Code records", () => {
    writeDatabase(at("t3"), upstreamHistory);
    writeDatabase(at("m3"), m3History);
    writeDatabase(at("own"), migrationManifest);
    writeDatabase(at("first-release"), firstReleaseHistory);
    writeDatabase(at("unclear"), shared);
    const names = ["t3", "m3", "own", "first-release", "unclear", "missing"];
    expect(names.filter((name) => isUpstreamStateDir(at(name)))).toEqual(["t3", "m3"]);
  });
});
