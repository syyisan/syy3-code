// @effect-diagnostics nodeBuiltinImport:off - Desktop calls this before the Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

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
  for (const candidate of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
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
export function copyLiveDatabase(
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
