// @effect-diagnostics nodeBuiltinImport:off - Desktop calls this before the Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

export const OWNER_LOCK_FILE = "server-owner.sqlite";

const isSqliteBusy = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 0xff) === 5;

/** A running server holds an exclusive transaction on `server-owner.sqlite`. */
export function isOwnedByLiveServer(stateDir: string): boolean {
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

export function removeDatabaseArtifacts(databasePath: string) {
  for (const candidate of [
    databasePath,
    `${databasePath}-wal`,
    `${databasePath}-shm`,
    `${databasePath}-journal`,
  ]) {
    NodeFS.rmSync(candidate, { force: true });
  }
}

export function verifyQuickCheck(database: NodeSqlite.DatabaseSync, databasePath: string) {
  const rows = database.prepare("PRAGMA quick_check").all() as ReadonlyArray<{
    readonly quick_check?: unknown;
  }>;
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    throw new Error(`Staged SQLite database failed PRAGMA quick_check at ${databasePath}.`);
  }
}

/** Snapshots a database whose server is writing to it. The source is opened read-only. */
function copyLiveDatabase(
  source: string,
  destination: string,
  emptyError: (database: string) => Error,
) {
  removeDatabaseArtifacts(destination);
  const database = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 30000");
    // VACUUM INTO turns an empty source into a database of one page.
    if (database.prepare("PRAGMA page_count").get()?.page_count === 0) {
      throw emptyError(source);
    }
    database.prepare("VACUUM INTO ?").run(destination);
  } finally {
    database.close();
  }
}

const LIVE_NO_SHM_ERROR =
  "Source server is actively writing without a WAL shared-memory index; retry after startup or shutdown.";

/** Another process removed the file, or holds it, as a server that starts or stops does. */
export const isTakenByAnotherProcess = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  ["ENOENT", "EBUSY", "EACCES", "EPERM"].includes(String(error.code));

/**
 * Copies a database without opening it, or snapshots one whose server runs, which can start at any
 * point during the copy. Returns whether the server was running. The copy has no -shm: SQLite
 * rebuilds that index safely, and a stale one beside a fresh -wal can corrupt it.
 */
export function copyDatabase({
  source,
  destination,
  isLive,
  emptyError,
  sidecars = ["-wal"],
}: {
  readonly source: string;
  readonly destination: string;
  readonly isLive: () => boolean;
  readonly emptyError: (database: string) => Error;
  readonly sidecars?: ReadonlyArray<string>;
}): boolean {
  const copyLive = (cause?: unknown) => {
    if (NodeFS.existsSync(`${source}-shm`)) {
      // A live server already holds -shm and writes concurrently; VACUUM INTO avoids torn pages.
      copyLiveDatabase(source, destination, emptyError);
      return true;
    }
    removeDatabaseArtifacts(destination);
    throw new Error(LIVE_NO_SHM_ERROR, cause === undefined ? undefined : { cause });
  };
  if (isLive()) return copyLive();

  removeDatabaseArtifacts(destination);
  try {
    NodeFS.copyFileSync(source, destination);
    for (const suffix of sidecars) {
      if (NodeFS.existsSync(source + suffix)) {
        NodeFS.copyFileSync(source + suffix, destination + suffix);
      }
    }
  } catch (error) {
    if (isTakenByAnotherProcess(error) && isLive()) return copyLive(error);
    throw error;
  }
  return isLive() ? copyLive() : false;
}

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
