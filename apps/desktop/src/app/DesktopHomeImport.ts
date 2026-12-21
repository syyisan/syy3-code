// @effect-diagnostics nodeBuiltinImport:off - Runs synchronously from main.ts, before Electron is ready and before anything creates the new data home.
/**
 * DesktopHomeImport - the first launch copies a T3 Code or M3 Code home into this app's own home.
 * The source is only ever read. Everything is staged beside the destination and `userdata` is
 * renamed into place last, so an interrupted import runs again from the start.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { APP_HOME_DIR_NAME, UPSTREAM_HOME_DIR_NAME } from "@t3tools/shared/appIdentity";
import {
  findLinkedIncompatibleBackup,
  incompatibleBackupPrefix,
} from "@t3tools/shared/databaseBackupNames";
import {
  LAST_SHARED_MIGRATION_ID,
  migrationManifest,
  startupMigrationHistoryProblem,
  type MigrationRow,
} from "@t3tools/shared/databaseMigrationHistory";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

export interface HomeImportReport {
  readonly source: string;
  readonly destination: string;
  /** The source's server was running, so the copy's unfinished and scheduled work is paused. */
  readonly sourceWasRunning: boolean;
  /** The source was linked to Remote Connect; the link is not copied. */
  readonly leftConnectLink: boolean;
  readonly skipped: ReadonlyArray<string>;
  readonly databaseIssue?: "incompatible";
}

export type HomeImportOutcome =
  | { readonly _tag: "NotNeeded" }
  | ({ readonly _tag: "Imported" } & HomeImportReport)
  | { readonly _tag: "Recovered"; readonly source?: string; readonly backup: string };

/**
 * A source database with nothing in it. `olderDatabase` is a V1 database beside it with data, or,
 * when `olderDataUnconfirmed`, with a log of changes that may or may not hold data.
 */
export class EmptySourceDatabaseError extends Schema.TaggedError<EmptySourceDatabaseError>()(
  "EmptySourceDatabaseError",
  {
    database: Schema.String,
    olderDatabase: Schema.optionalKey(Schema.String),
    olderDataUnconfirmed: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return `The source database at ${this.database} is empty.`;
  }
}

/** The database still shares its file with another name, so starting the server could corrupt it. */
export class DatabaseHasTwoNamesError extends Schema.TaggedError<DatabaseHasTwoNamesError>()(
  "DatabaseHasTwoNamesError",
  {
    database: Schema.String,
    /** Absent when the other name is not in the database's folder. */
    backup: Schema.optionalKey(Schema.String),
    backupHasPendingWrites: Schema.Boolean,
  },
) {
  override get message(): string {
    return `The database at ${this.database} is the same file as ${this.backup ?? "another name outside its folder"}.`;
  }
}

const isDatabaseHasTwoNamesError = Schema.is(DatabaseHasTwoNamesError);

/** The file system does not report how many names the V1 database has. */
export class DatabaseNameCountUnknownError extends Schema.TaggedError<DatabaseNameCountUnknownError>()(
  "DatabaseNameCountUnknownError",
  { database: Schema.String },
) {
  override get message(): string {
    return `Could not find out whether the database at ${this.database} has another name.`;
  }
}

const isDatabaseNameCountUnknownError = Schema.is(DatabaseNameCountUnknownError);

/** Whether the database can be opened safely could not be found out. */
export class DatabaseNamesUnknownError extends Schema.TaggedError<DatabaseNamesUnknownError>()(
  "DatabaseNamesUnknownError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not check the databases in ${this.stateDir}.`;
  }
}

/** What this launch's import did, for startup to log and show. */
export const DesktopHomeImport = Context.Reference<HomeImportOutcome>(
  "@t3tools/desktop/app/DesktopHomeImport",
  { defaultValue: () => ({ _tag: "NotNeeded" }) },
);

// Caches, logs, locks and worktrees stay with the app that made them.
const STATE_FILES = [
  "client-settings.json",
  "desktop-settings.json",
  "keybindings.json",
  "local-engines.json",
  "plugins-state.json",
  "settings.json",
];
const STATE_DIRECTORIES = ["attachments", "mtls", "providers", "secrets", "themes"];
const HOME_DIRECTORIES = ["plugins", "tools", "workflows"];
// Tools run from these and can hold files open exclusively; the app can rebuild what is skipped.
const LOCKABLE_DIRECTORIES = new Set(["providers", "plugins", "tools"]);
// Their tokens are encrypted with Electron safeStorage. On Windows the key travels with the
// profile's `Local State` (see DesktopUserData); elsewhere it belongs to the source app's keychain.
const SAFE_STORAGE_FILES = ["connection-catalog.json", "saved-environments.json"];
// Remote Connect's link: two apps holding one relay credential and tunnel would take over each other.
const CONNECT_SECRET_PREFIX = "cloud-";
const STAGING_PREFIX = ".home-import-";
const LOCK_FILE = "home-import.lock.sqlite";
const OWNER_LOCK_FILE = "server-owner.sqlite";
// V1 homes only have state.sqlite, which the server imports on its first start.
const DATABASES = ["statev2.sqlite", "state.sqlite"];

const SettingsJson = fromLenientJson(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeUnknownSync(SettingsJson);

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;
const isMissing = (error: unknown) => errorCode(error) === "ENOENT";
const isLocked = (error: unknown) =>
  ["EBUSY", "EACCES", "EPERM"].includes(String(errorCode(error)));

interface CopyOptions {
  readonly include?: (name: string) => boolean;
  /** Without it, a file another process holds fails the import. */
  readonly onLocked?: ((path: string) => void) | undefined;
}

/** Copies regular files and folders. Links and SQLite -shm indexes are skipped. */
function copyEntry(source: string, destination: string, options: CopyOptions = {}) {
  try {
    const info = NodeFS.lstatSync(source);
    if (info.isFile()) {
      // SQLite rebuilds -shm on open; a stale -shm next to a fresh -wal can corrupt the copy.
      if (source.endsWith("-shm")) return;
      NodeFS.copyFileSync(source, destination);
    }
    if (!info.isDirectory()) return;
    NodeFS.mkdirSync(destination, { recursive: true, mode: info.mode });
    for (const name of NodeFS.readdirSync(source)) {
      if (options.include?.(name) === false) continue;
      copyEntry(NodePath.join(source, name), NodePath.join(destination, name), options);
    }
  } catch (error) {
    // A running source app can delete a file while it is being copied.
    if (isMissing(error)) return;
    if (!options.onLocked || !isLocked(error)) throw error;
    options.onLocked(source);
  }
}

const isSqliteBusy = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 0xff) === 5;

const RENAME_PAUSE = new Int32Array(new SharedArrayBuffer(4));

function renameWithRetry(from: string, to: string, attempts = 8) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      NodeFS.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= attempts || !isLocked(error)) throw error;
      Atomics.wait(RENAME_PAUSE, 0, 0, attempt * 25);
    }
  }
}

/** A running server holds an exclusive transaction on `server-owner.sqlite`. */
function isOwnedByLiveServer(stateDir: string): boolean {
  const ownerPath = NodePath.join(stateDir, OWNER_LOCK_FILE);
  if (!NodeFS.existsSync(ownerPath)) return false;
  try {
    const database = new NodeSqlite.DatabaseSync(ownerPath, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 0");
      database.prepare("SELECT count(*) FROM sqlite_master").get();
      return false;
    } finally {
      database.close();
    }
  } catch (error) {
    return isSqliteBusy(error);
  }
}

function removeDatabaseArtifacts(databasePath: string) {
  for (const candidate of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    NodeFS.rmSync(candidate, { force: true });
  }
}

function verifyQuickCheck(database: NodeSqlite.DatabaseSync, databasePath: string) {
  const rows = database.prepare("PRAGMA quick_check").all() as ReadonlyArray<{
    readonly quick_check?: unknown;
  }>;
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    throw new Error(`Staged SQLite database failed PRAGMA quick_check at ${databasePath}.`);
  }
}

function readHistory(database: NodeSqlite.DatabaseSync): MigrationRow[] {
  if (
    !database
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get()
  ) {
    return [];
  }
  return database
    .prepare("SELECT migration_id, name FROM effect_sql_migrations")
    .all()
    .map((row) => {
      if (
        typeof row.migration_id !== "number" ||
        !Number.isSafeInteger(row.migration_id) ||
        typeof row.name !== "string"
      ) {
        throw new Error("Invalid SQLite migration history.");
      }
      return { id: row.migration_id, name: row.name };
    });
}

const fileInfo = (path: string) => NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0");
const WAL_HEADER_SIZE = 32n;

/**
 * Page 1 holds only the schema, so a database with a table has a second page. A non-empty log may
 * hold uncommitted pages, in the file or in the log itself, so data there is only possible. Read
 * from the header and sizes alone: opening it could change its log.
 */
function olderSqliteData(file: string): "committed" | "possible" | undefined {
  try {
    using handle = {
      fd: NodeFS.openSync(file, "r"),
      [Symbol.dispose]() {
        NodeFS.closeSync(this.fd);
      },
    };
    const header = Buffer.alloc(100);
    if (NodeFS.readSync(handle.fd, header, 0, header.length, 0) !== header.length) return;
    if (!header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) return;
    const stored = header.readUInt16BE(16);
    const pageSize = stored === 1 ? 65536 : stored;
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return;
    const journalSize = fileInfo(`${file}-journal`)?.size ?? 0n;
    const walSize = fileInfo(`${file}-wal`)?.size ?? 0n;
    if (journalSize === 0n && NodeFS.fstatSync(handle.fd).size >= 2 * pageSize) return "committed";
    return journalSize > 0n || walSize > WAL_HEADER_SIZE ? "possible" : undefined;
  } catch {
    return;
  }
}

function emptyDatabaseError(database: string) {
  const older = NodePath.join(NodePath.dirname(database), "state.sqlite");
  const data = older === database ? undefined : olderSqliteData(older);
  return new EmptySourceDatabaseError({
    database,
    ...(data === undefined ? {} : { olderDatabase: older }),
    ...(data === "possible" ? { olderDataUnconfirmed: true } : {}),
  });
}

function copyLiveDatabase(source: string, destination: string) {
  removeDatabaseArtifacts(destination);
  const database = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 30000");
    // VACUUM INTO turns an empty source into a database of one page.
    if (database.prepare("PRAGMA page_count").get()?.page_count === 0) {
      throw emptyDatabaseError(source);
    }
    database.prepare("VACUUM INTO ?").run(destination);
  } finally {
    database.close();
  }
}

const LIVE_NO_SHM_ERROR =
  "Source server is actively writing without a WAL shared-memory index; retry after startup or shutdown.";

function copyLiveOrThrow(source: string, destination: string, cause?: unknown): true {
  if (NodeFS.existsSync(`${source}-shm`)) {
    // A live server already holds -shm and writes concurrently; VACUUM INTO avoids torn pages.
    copyLiveDatabase(source, destination);
    return true;
  }
  removeDatabaseArtifacts(destination);
  throw new Error(LIVE_NO_SHM_ERROR, cause === undefined ? undefined : { cause });
}

/** Copies or snapshots a SQLite database without opening an unindexed closed database. */
function copyDatabase(source: string, destination: string, stateDir: string): boolean {
  if (isOwnedByLiveServer(stateDir)) {
    return copyLiveOrThrow(source, destination);
  }

  removeDatabaseArtifacts(destination);
  try {
    NodeFS.copyFileSync(source, destination);
    const wal = `${source}-wal`;
    if (NodeFS.existsSync(wal)) {
      // Never copy source -shm: SQLite rebuilds the index safely from db + -wal when opened.
      NodeFS.copyFileSync(wal, `${destination}-wal`);
    }
  } catch (error) {
    if ((isMissing(error) || isLocked(error)) && isOwnedByLiveServer(stateDir)) {
      return copyLiveOrThrow(source, destination, error);
    }
    throw error;
  }

  if (isOwnedByLiveServer(stateDir)) {
    return copyLiveOrThrow(source, destination);
  }

  return false;
}

function stagedDatabaseIssue(path: string): HomeImportReport["databaseIssue"] {
  using database = new NodeSqlite.DatabaseSync(path);
  if (NodeFS.existsSync(`${path}-wal`)) {
    const checkpoint = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0) throw new Error("Could not checkpoint the copied SQLite database.");
  }
  verifyQuickCheck(database, path);
  return startupMigrationHistoryProblem(readHistory(database)) ? "incompatible" : undefined;
}

const manifestNames = new Map<number, string>(migrationManifest);
const sharedMigrationCount = migrationManifest.filter(
  ([id]) => id <= LAST_SHARED_MIGRATION_ID,
).length;

function isRejectedUpstreamHistory(database: NodeSqlite.DatabaseSync) {
  const history = readHistory(database);
  const shared = history.filter(({ id }) => id <= LAST_SHARED_MIGRATION_ID);
  const later = history.filter(({ id }) => id > LAST_SHARED_MIGRATION_ID);
  return (
    shared.length === sharedMigrationCount &&
    new Set(shared.map(({ id }) => id)).size === sharedMigrationCount &&
    shared.every(({ id, name }) => manifestNames.get(id) === name) &&
    later.length > 0 &&
    new Set(later.map(({ id }) => id)).size === later.length &&
    later.every(({ id, name }) => manifestNames.get(id) !== name) &&
    startupMigrationHistoryProblem(history) !== undefined
  );
}

const sameFile = (left: NodeFS.BigIntStats, right: NodeFS.BigIntStats | undefined) =>
  right?.isFile() === true && left.dev === right.dev && left.ino === right.ino;
const databaseSidecars = (file: string) =>
  ["-wal", "-shm", "-journal"].map((suffix) => file + suffix);
const hasLinkedSidecar = (file: string) =>
  databaseSidecars(file).some((path) => {
    const info = fileInfo(path);
    return info !== undefined && (!info.isFile() || info.nlink !== 1n);
  });

/** Readers leave an empty -wal behind, so only content marks writes SQLite has yet to apply. */
const hasPendingWrites = (file: string) =>
  [`${file}-wal`, `${file}-journal`].some((path) => {
    const info = fileInfo(path);
    return info !== undefined && (!info.isFile() || info.size !== 0n);
  });

/**
 * SQLite rejects a URI authority other than `localhost`, so a UNC path (`\\server\share`) keeps its
 * server in the path: `file:////server/share/...`, which Windows reads as the same UNC path. The
 * server comes from the path, because a URL drops `localhost` and punycodes other names.
 */
export function sqliteFileUri(
  file: string,
  params: Readonly<Record<string, string>>,
  windows = NodePath.sep === "\\",
) {
  const url = NodeURL.pathToFileURL(file, { windows });
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const uncServer = windows
    ? /^(?:[\\/]{2}\?[\\/]UNC[\\/]|[\\/]{2})([^\\/]+)[\\/]/i.exec(file)?.[1]
    : undefined;
  // `\\?\C:\...` is a local path; `\\.\` names a device, which the URL keeps as its host.
  const server = uncServer === undefined || uncServer === "?" ? url.hostname : uncServer;
  if (server === "") return url.href;
  return `file:////${encodeURIComponent(server)}${url.pathname}${url.search}`;
}

function checkRecoveryDatabase(file: string, { immutable = false } = {}) {
  // `immutable` reads the file alone, creating no -wal or -shm and ignoring any log.
  const uri = sqliteFileUri(file, immutable ? { immutable: "1" } : {});
  using database = new NodeSqlite.DatabaseSync(uri, { readOnly: true });
  return isRejectedUpstreamHistory(database);
}

function makeStandaloneDatabase(file: string) {
  using database = new NodeSqlite.DatabaseSync(sqliteFileUri(file, { mode: "rw" }));
  if (!isRejectedUpstreamHistory(database)) return false;
  verifyQuickCheck(database, file);
  const checkpoint = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return (
    checkpoint?.busy === 0 &&
    database.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode === "delete"
  );
}

function recoverDatabase(stateDir: string, now: string) {
  try {
    if (
      !fileInfo(stateDir)?.isDirectory() ||
      !fileInfo(NodePath.dirname(stateDir))?.isDirectory()
    ) {
      return undefined;
    }
    const name = DATABASES.find((name) => fileInfo(NodePath.join(stateDir, name)) !== undefined);
    if (name === undefined) return undefined;
    const file = NodePath.join(stateDir, name);
    const original = fileInfo(file);
    if (!original?.isFile()) return undefined;
    // Decide from names and logs alone: opening the file would start a log under its own name.
    const linkedBackup = original.nlink === 1n ? undefined : findLinkedIncompatibleBackup(file);
    if (original.nlink !== 1n && (linkedBackup === undefined || hasPendingWrites(linkedBackup))) {
      return undefined;
    }
    if (isOwnedByLiveServer(stateDir) || hasLinkedSidecar(file) || !checkRecoveryDatabase(file)) {
      return undefined;
    }

    const lockPath = NodePath.join(stateDir, OWNER_LOCK_FILE);
    const lockInfo = fileInfo(lockPath);
    if (lockInfo && (!lockInfo.isFile() || lockInfo.nlink !== 1n)) return undefined;
    using owner = new NodeSqlite.DatabaseSync(lockPath, { timeout: 0 });
    owner.exec("BEGIN EXCLUSIVE");
    owner.prepare("SELECT 1 FROM sqlite_schema").get();
    const locked = fileInfo(file);
    if (!locked || !sameFile(original, locked) || hasLinkedSidecar(file)) return undefined;
    if (locked.nlink !== (linkedBackup === undefined ? 1n : 2n)) return undefined;
    if (linkedBackup !== undefined && !sameFile(locked, fileInfo(linkedBackup))) return undefined;
    // A leftover V1 file would be copied back to V2 by the server on startup.
    const legacy = NodePath.join(stateDir, "state.sqlite");
    const legacyInfo = name === "state.sqlite" ? undefined : fileInfo(legacy);
    if (legacyInfo) {
      if (!legacyInfo.isFile() || legacyInfo.nlink !== 1n || hasLinkedSidecar(legacy)) {
        return undefined;
      }
      using database = new NodeSqlite.DatabaseSync(legacy, { readOnly: true });
      if (startupMigrationHistoryProblem(readHistory(database))) return undefined;
      verifyQuickCheck(database, legacy);
    }

    // Another tool can write through the backup's name. Its log belongs to the shared inode, so
    // opening the backup after a checkpoint here would put that log's older pages back.
    if (linkedBackup !== undefined && hasPendingWrites(linkedBackup)) return undefined;

    if (!makeStandaloneDatabase(file)) return undefined;
    if (databaseSidecars(file).some((path) => fileInfo(path))) return undefined;
    if (!sameFile(locked, fileInfo(file))) return undefined;
    if (linkedBackup !== undefined) {
      NodeFS.unlinkSync(file);
      return { backup: linkedBackup, name };
    }
    const backup = NodePath.join(
      stateDir,
      `${incompatibleBackupPrefix(file)}${now.replaceAll(/[^0-9TZ]/g, "-")}-${NodeCrypto.randomUUID()}`,
    );
    if (fileInfo(backup) !== undefined) return undefined;
    renameWithRetry(file, backup);
    return { backup, name };
  } catch {
    return undefined;
  }
}

/**
 * Throws while the database the server would open is also another file name. Any reason that kept
 * `recoverDatabase` from finishing the move ends here, because opening it would start a second log.
 */
function requireSingleDatabaseName(stateDir: string) {
  try {
    const database = DATABASES.map((name) => NodePath.join(stateDir, name)).find(
      (file) => fileInfo(file) !== undefined,
    );
    if (database === undefined) return;
    const backup = findLinkedIncompatibleBackup(database);
    if (backup !== undefined) {
      throw new DatabaseHasTwoNamesError({
        database,
        backup,
        backupHasPendingWrites: hasPendingWrites(backup),
      });
    }
    const info = fileInfo(database);
    if (!info?.isFile() || info.nlink === 1n) return;
    // The server copies a V1 database into a new V2 one, which would then miss what the other name
    // holds. A V2 database it opens in place may be hard linked by the user if this app can use it.
    if (NodePath.basename(database) === "state.sqlite") {
      // Some file systems report no link count (0), which says nothing about other names.
      if (info.nlink === 0n) throw new DatabaseNameCountUnknownError({ database });
      throw new DatabaseHasTwoNamesError({ database, backupHasPendingWrites: false });
    }
    const refuse = () =>
      info.nlink === 0n
        ? new DatabaseNameCountUnknownError({ database })
        : new DatabaseHasTwoNamesError({ database, backupHasPendingWrites: false });
    // A log or index shared with another name shows that name's view, not this one's.
    if (hasLinkedSidecar(database)) throw refuse();
    let rejected = true;
    try {
      // Committed rows in this name's log are part of the database the server would open. A
      // reader adds only -shm beside an existing log; without one, nothing is created.
      rejected = checkRecoveryDatabase(database, { immutable: !hasPendingWrites(database) });
    } catch {
      // An unreadable database may be half-written through its other name.
    }
    if (rejected) throw refuse();
  } catch (cause) {
    if (isDatabaseHasTwoNamesError(cause) || isDatabaseNameCountUnknownError(cause)) throw cause;
    throw new DatabaseNamesUnknownError({ stateDir, cause });
  }
}

/** Keeps the copy from repeating work the running source app is doing. */
function pauseWork(databasePath: string, now: string) {
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    const hasTable = (name: string) =>
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) !== undefined;
    if (hasTable("orchestration_v2_effect_outbox")) {
      const reason = "Cancelled on import: the source app was still running.";
      database
        .prepare(
          `UPDATE OR IGNORE orchestration_v2_effect_outbox
           SET status = 'cancelled', lease_owner = NULL, completed_at = ?, updated_at = ?,
               last_error = ?
           WHERE status IN ('pending', 'running')`,
        )
        .run(now, now, reason);
      const remaining = database
        .prepare(
          "SELECT 1 FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running') LIMIT 1",
        )
        .get();
      if (remaining !== undefined) {
        database
          .prepare(
            `UPDATE orchestration_v2_effect_outbox
             SET status = 'failed', lease_owner = NULL, completed_at = ?, updated_at = ?,
                 last_error = ?
             WHERE status IN ('pending', 'running')`,
          )
          .run(now, now, reason);
      }
    }
    if (hasTable("scheduled_tasks")) {
      database.exec("UPDATE scheduled_tasks SET enabled = 0 WHERE enabled = 1");
    }
    if (hasTable("workflow_runs")) {
      database.exec(
        "UPDATE workflow_runs SET held = 1 WHERE ended_at IS NULL AND status = 'paused' AND held = 0",
      );
    }
  } finally {
    database.close();
  }
}

/** Rewrites a copied settings document; one that does not parse is left for the app to report. */
function updateSettings(
  filePath: string,
  update: (settings: Record<string, unknown>) => Record<string, unknown>,
) {
  let settings: Record<string, unknown> = {};
  try {
    settings = decodeSettings(NodeFS.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (!isMissing(error)) return;
  }
  NodeFS.writeFileSync(filePath, `${JSON.stringify(update(settings), null, 2)}\n`);
}

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const withoutContinuation = (overrides: unknown) =>
  !isRecordObject(overrides)
    ? overrides
    : Object.fromEntries(
        Object.entries(overrides).map(([projectId, value]) => {
          if (!isRecordObject(value)) return [projectId, value];
          const { continueThreadsAfterServerUpdate: _, ...rest } = value;
          return [projectId, rest];
        }),
      );

function stageHome(input: {
  readonly sourceHome: string;
  readonly staging: string;
  readonly platform: NodeJS.Platform;
  readonly now: string;
}): Pick<HomeImportReport, "sourceWasRunning" | "leftConnectLink" | "skipped" | "databaseIssue"> {
  const source = NodePath.join(input.sourceHome, "userdata");
  const staged = NodePath.join(input.staging, "userdata");
  let sourceWasRunning = isOwnedByLiveServer(source);
  let leftConnectLink = false;
  const skipped: Array<string> = [];
  NodeFS.mkdirSync(staged, { recursive: true });

  const databaseName = DATABASES.find((name) => NodeFS.existsSync(NodePath.join(source, name)));
  let databaseIssue: HomeImportReport["databaseIssue"];
  if (databaseName !== undefined) {
    const database = NodePath.join(staged, databaseName);
    const sourceDatabase = NodePath.join(source, databaseName);
    const dbUsedLive = copyDatabase(sourceDatabase, database, source);
    // SQLite opens an empty file as a valid database, and importing it would end all retries.
    if (NodeFS.statSync(database).size === 0) throw emptyDatabaseError(sourceDatabase);
    sourceWasRunning ||= dbUsedLive;
    databaseIssue = stagedDatabaseIssue(database);
    if (databaseIssue) {
      removeDatabaseArtifacts(database);
      skipped.push(databaseName, "attachments");
    } else if (sourceWasRunning) {
      pauseWork(database, input.now);
    }
  }

  const safeStorageFiles = input.platform === "win32" ? SAFE_STORAGE_FILES : [];
  if (input.platform !== "win32") {
    for (const name of SAFE_STORAGE_FILES) {
      if (!NodeFS.existsSync(NodePath.join(source, name))) continue;
      skipped.push(`${name} (encrypted with the source app's keychain key)`);
    }
  }
  const onLocked = (path: string) => skipped.push(`${path} (in use)`);
  for (const name of [...STATE_FILES, ...safeStorageFiles, ...STATE_DIRECTORIES]) {
    if (name === "attachments" && databaseIssue) continue;
    copyEntry(NodePath.join(source, name), NodePath.join(staged, name), {
      include: (entry) => {
        if (name !== "secrets" || !entry.startsWith(CONNECT_SECRET_PREFIX)) return true;
        leftConnectLink = true;
        return false;
      },
      onLocked: LOCKABLE_DIRECTORIES.has(name) ? onLocked : undefined,
    });
  }
  if (leftConnectLink) skipped.push("Remote Connect link secrets");
  for (const name of HOME_DIRECTORIES) {
    copyEntry(NodePath.join(input.sourceHome, name), NodePath.join(input.staging, name), {
      onLocked: LOCKABLE_DIRECTORIES.has(name) ? onLocked : undefined,
    });
  }

  // The source's worktree folders are its own: sharing them would let this app's cleanup delete
  // worktrees the source still uses.
  const serverSettings = NodePath.join(staged, "settings.json");
  if (sourceWasRunning || NodeFS.existsSync(serverSettings)) {
    updateSettings(serverSettings, (settings) => {
      const { worktreesDirectory, previousWorktreesDirectories: _, ...rest } = settings;
      if (worktreesDirectory) skipped.push("the custom worktrees folder setting");
      if (!sourceWasRunning) return rest;
      return {
        ...rest,
        autoResumeLimitedThreads: false,
        continueThreadsAfterServerUpdate: false,
        workflowsEnabled: false,
        ...(rest.projectSettingsOverrides === undefined
          ? {}
          : { projectSettingsOverrides: withoutContinuation(rest.projectSettingsOverrides) }),
      };
    });
  }
  // Both apps cannot publish the same Tailscale HTTPS port.
  const desktopSettings = NodePath.join(staged, "desktop-settings.json");
  if (NodeFS.existsSync(desktopSettings)) {
    updateSettings(desktopSettings, (settings) => ({ ...settings, tailscaleServeEnabled: false }));
  }
  return {
    sourceWasRunning,
    leftConnectLink,
    skipped,
    ...(databaseIssue ? { databaseIssue } : {}),
  };
}

/**
 * Imports `sourceHome` into `destinationHome` unless the destination already has `userdata` or the
 * source has none. Throws without creating `userdata` when the copy fails.
 */
export function importHome(input: {
  readonly sourceHome: string;
  readonly destinationHome: string;
  readonly platform: NodeJS.Platform;
  readonly now: string;
}): HomeImportOutcome {
  const destination = NodePath.join(input.destinationHome, "userdata");
  const source = NodePath.join(input.sourceHome, "userdata");
  const needed = () => !NodeFS.existsSync(destination) && NodeFS.existsSync(source);
  if (!needed()) return { _tag: "NotNeeded" };

  NodeFS.mkdirSync(input.destinationHome, { recursive: true });
  const lock = new NodeSqlite.DatabaseSync(NodePath.join(input.destinationHome, LOCK_FILE));
  try {
    // A second launch waits here for the first one's import; a crash releases the lock.
    lock.exec("PRAGMA busy_timeout = 600000");
    lock.exec("BEGIN EXCLUSIVE");
    if (!needed()) return { _tag: "NotNeeded" };
    for (const name of NodeFS.readdirSync(input.destinationHome)) {
      if (!name.startsWith(STAGING_PREFIX)) continue;
      try {
        NodeFS.rmSync(NodePath.join(input.destinationHome, name), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best-effort cleanup of interrupted staging directories.
      }
    }
    const staging = NodeFS.mkdtempSync(NodePath.join(input.destinationHome, STAGING_PREFIX));
    try {
      const staged = stageHome({ ...input, staging });
      for (const name of HOME_DIRECTORIES) {
        const copy = NodePath.join(staging, name);
        const target = NodePath.join(input.destinationHome, name);
        if (NodeFS.existsSync(copy) && !NodeFS.existsSync(target)) renameWithRetry(copy, target);
      }
      // The commit point: until this rename, the next launch imports again.
      renameWithRetry(NodePath.join(staging, "userdata"), destination);
      return { _tag: "Imported", source, destination, ...staged };
    } finally {
      try {
        NodeFS.rmSync(staging, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Ignore cleanup failures so real import results or errors are preserved.
      }
    }
  } finally {
    lock.close();
  }
}

export const startupImportHomes = (homeDirectory: string) => ({
  sourceHome: NodePath.join(homeDirectory, UPSTREAM_HOME_DIR_NAME),
  destinationHome: NodePath.join(homeDirectory, APP_HOME_DIR_NAME),
  destinationStateDir: NodePath.join(homeDirectory, APP_HOME_DIR_NAME, "userdata"),
});

/** Only an installed app using its default home imports; `T3CODE_HOME` and dev runs never do. */
export function importHomeAtStartup(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly isPackaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly now: string;
}): HomeImportOutcome {
  const configured = (name: string) => (input.env[name]?.trim() ?? "") !== "";
  if (!input.isPackaged || configured("T3CODE_HOME") || configured("VITE_DEV_SERVER_URL")) {
    return { _tag: "NotNeeded" };
  }
  const { sourceHome, destinationHome, destinationStateDir } = startupImportHomes(
    input.homeDirectory,
  );
  const recovered = recoverDatabase(destinationStateDir, input.now);
  if (recovered !== undefined) {
    const sourceDatabase = NodePath.join(sourceHome, "userdata", recovered.name);
    let source: string | undefined;
    try {
      if (NodeFS.statSync(sourceDatabase).isFile()) source = sourceHome;
    } catch {
      // The backup notice can stand on its own if the source cannot be verified.
    }
    return { _tag: "Recovered", backup: recovered.backup, ...(source ? { source } : {}) };
  }
  requireSingleDatabaseName(destinationStateDir);
  return importHome({ sourceHome, destinationHome, platform: input.platform, now: input.now });
}
