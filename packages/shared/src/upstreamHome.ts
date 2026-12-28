// @effect-diagnostics nodeBuiltinImport:off - Desktop calls this before the Effect runtime starts.
/** Tells T3 Code's and M3 Code's own data home, and a database they wrote, from this app's. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { FORBIDDEN_SHARED_HOME_DIR_NAMES } from "./appIdentity.ts";
import { sqliteFileUri } from "./databaseCopy.ts";
import {
  LAST_SHARED_MIGRATION_ID,
  migrationManifest,
  sameIdAsUpstream,
  skippedV2Migrations,
  type MigrationRow,
} from "./databaseMigrationHistory.ts";

const DATABASE = "statev2.sqlite";
const UPSTREAM_STATE_DIR_NAMES = ["userdata", "dev"];
// Only a new, and so small, database can hold a server's whole migration history in its log alone.
const MAX_LOG_COPY_BYTES = 64 * 1024 * 1024;

// M3 Code gives its migrations through this id the number and name they have here. Every release of
// this app has recorded later ones.
const LAST_M3_MIGRATION_ID = 138;

const manifestNames = new Map<number, string>(migrationManifest);

const isOwnMigration = ({ id, name }: MigrationRow) =>
  id > LAST_M3_MIGRATION_ID && manifestNames.get(id) === name && !sameIdAsUpstream.has(id);

/** This app's ledger holds each of its own migrations up to the newest one recorded. */
const isOwnHistory = (history: ReadonlyArray<MigrationRow>) =>
  history.some(isOwnMigration) && skippedV2Migrations(history).length === 0;

const isUpstreamHistory = (history: ReadonlyArray<MigrationRow>) =>
  history.some(({ id }) => id > LAST_SHARED_MIGRATION_ID && !sameIdAsUpstream.has(id)) &&
  !history.some(isOwnMigration);

function readHistory(database: NodeSqlite.DatabaseSync): ReadonlyArray<MigrationRow> {
  return database
    .prepare("SELECT migration_id, name FROM effect_sql_migrations")
    .all()
    .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
}

/** `immutable` takes no lock and creates no file, even beside a running server, but skips the log. */
function readFileHistory(file: string): ReadonlyArray<MigrationRow> {
  try {
    if (!NodeFS.existsSync(file)) return [];
    using database = new NodeSqlite.DatabaseSync(sqliteFileUri(file, { immutable: "1" }), {
      readOnly: true,
    });
    return readHistory(database);
  } catch {
    return [];
  }
}

/** The history with the log applied, read from a copy so that the original gets no lock or index. */
function readLoggedHistory(file: string): ReadonlyArray<MigrationRow> {
  let directory: string | undefined;
  try {
    // SQLite keeps the log beside the file a link leads to.
    const source = NodeFS.realpathSync(file);
    const logSize = NodeFS.statSync(`${source}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    if (logSize === 0 || logSize + NodeFS.statSync(source).size > MAX_LOG_COPY_BYTES) return [];
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "syy3code-ledger-"));
    const copy = NodePath.join(directory, DATABASE);
    NodeFS.copyFileSync(source, copy);
    NodeFS.copyFileSync(`${source}-wal`, `${copy}-wal`);
    using database = new NodeSqlite.DatabaseSync(copy);
    return readHistory(database);
  } catch {
    return [];
  } finally {
    if (directory !== undefined) NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

/** Whether this app has run on the database in `stateDir`. */
function isOwnStateDir(stateDir: string) {
  const file = NodePath.join(stateDir, DATABASE);
  return isOwnHistory(readFileHistory(file)) || isOwnHistory(readLoggedHistory(file));
}

/**
 * Whether T3 Code or M3 Code wrote the database in `stateDir` and this app has not run on it. False
 * when unsure. Changes nothing there.
 */
export function isUpstreamStateDir(stateDir: string): boolean {
  return (
    isUpstreamHistory(readFileHistory(NodePath.join(stateDir, DATABASE))) &&
    !isOwnStateDir(stateDir)
  );
}

/** Resolves links in the part of the path that exists. */
function canonicalPath(value: string): string {
  const resolved = NodePath.resolve(value);
  try {
    return NodeFS.realpathSync.native(resolved);
  } catch {
    const parent = NodePath.dirname(resolved);
    return parent === resolved
      ? resolved
      : NodePath.join(canonicalPath(parent), NodePath.basename(resolved));
  }
}

const statOf = (path: string) => {
  try {
    return NodeFS.statSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};

/** Paths in the canonical form. The file IDs also match a bind mount or another letter case. */
function isSamePlace(left: string, right: string, platform: NodeJS.Platform): boolean {
  const fold = (path: string) =>
    platform === "win32" || platform === "darwin" ? path.toLowerCase() : path;
  if (fold(left) === fold(right)) return true;
  const a = statOf(left);
  const b = a === undefined || a.ino === 0n ? undefined : statOf(right);
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

const withAncestors = (path: string): ReadonlyArray<string> => {
  const parent = NodePath.dirname(path);
  return parent === path ? [path] : [path, ...withAncestors(parent)];
};

/**
 * The T3 Code or M3 Code home (`~/.t3`, `~/.m3`) that this data home leads to, or undefined when
 * it is safe to use. A home this app already ran on stays usable: T3 Code cannot open its database
 * any more. A worktree's own `.t3`, even below `~/.t3/worktrees`, is a home of its own.
 * Only reads, and takes no lock.
 */
export function findUpstreamHome(input: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
}): string | undefined {
  const baseDir = canonicalPath(input.baseDir);
  const stateDir = canonicalPath(input.stateDir);
  const database = canonicalPath(NodePath.join(input.stateDir, DATABASE));
  const upstream = FORBIDDEN_SHARED_HOME_DIR_NAMES.map((name) =>
    NodePath.join(input.homeDirectory, name),
  ).find((home) => {
    const same = (path: string, ...names: ReadonlyArray<string>) =>
      isSamePlace(path, canonicalPath(NodePath.join(home, ...names)), input.platform);
    return (
      same(baseDir) ||
      UPSTREAM_STATE_DIR_NAMES.some(
        (name) =>
          same(stateDir, name) ||
          same(database, name, DATABASE) ||
          withAncestors(baseDir).some((path) => same(path, name)),
      )
    );
  });
  return upstream === undefined || isOwnStateDir(input.stateDir) ? undefined : upstream;
}
