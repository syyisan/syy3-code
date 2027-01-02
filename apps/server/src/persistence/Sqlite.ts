import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import {
  databaseNameCount,
  findLinkedIncompatibleBackup,
} from "@t3tools/shared/databaseBackupNames";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import {
  checkDatabaseFile,
  checkMigrations,
  hasPendingMigrations,
  isDatabaseBusy,
  runMigrations,
} from "./Migrations.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import { outsideServiceUpdate } from "../cloud/serviceUpdateGuard.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

import { APP_CLI_COMMAND, APP_NAME } from "@t3tools/shared/appIdentity";
export const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another ${APP_NAME} process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`${APP_CLI_COMMAND}\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const causeHasSqliteCode = (error: unknown, matches: (code: number) => boolean): boolean => {
  const seen = new Set<unknown>();
  let cause = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && matches(cause.errcode)) return true;
    cause = cause.cause;
  }
  return false;
};

const isDamagedDatabase = (error: SqlError.SqlError): boolean =>
  causeHasSqliteCode(error.cause, (code) => DAMAGED_SQLITE_CODES.has(code & 0xff));

// SQLITE_CORRUPT_INDEX: an index lost the entry of a row that is being deleted. The row itself is intact.
export const isMissingIndexEntry = (error: unknown): boolean =>
  causeHasSqliteCode(error, (code) => code === 779);

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The ${APP_NAME} database at ${dbPath} is damaged or is not a SQLite database, so ${APP_NAME} cannot start. To recover, quit ${APP_NAME}, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. ${APP_NAME} creates a new database on the next start.`,
    }),
  });

const refuseDatabaseWithTwoNames = Effect.fn("SqlitePersistence.refuseDatabaseWithTwoNames")(
  function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Without a V2 database, the V1 one is read to create it.
    const file = (yield* fs.exists(dbPath))
      ? dbPath
      : path.join(path.dirname(dbPath), "state.sqlite");
    const fail = (message: string, cause?: unknown) =>
      new SqlError.SqlError({
        reason: new SqlError.UnknownError({ cause, operation: "open", message }),
      });
    const backup = yield* Effect.try({
      try: () => findLinkedIncompatibleBackup(file),
      catch: (cause) => fail(`Could not check whether ${file} is safe to open.`, cause),
    });
    if (backup === undefined) {
      if (file === dbPath) return;
      // The V2 database is copied from this one. Another name, which can be anywhere, may hold
      // newer rows in its own log, and the copy would then be kept as V2 without them.
      const names = yield* Effect.try({
        try: () => databaseNameCount(file),
        catch: (cause) => fail(`Could not check whether ${file} is safe to copy.`, cause),
      });
      if (names === undefined || names === 1n) return;
      // Some file systems report no link count, which says nothing about other names.
      if (names === 0n) {
        return yield* fail(
          `The drive that holds the ${APP_NAME} database at ${file} does not report whether the file also has another name, so ${APP_NAME} cannot tell whether it holds all your data and does not copy it to ${dbPath}. Keep the file on a drive that reports this, such as the computer's internal drive, and start ${APP_NAME} again.`,
        );
      }
      return yield* fail(
        `The ${APP_NAME} database at ${file} is also another file name, so ${APP_NAME} cannot tell whether it holds all your data and does not copy it to ${dbPath}. Quit every app that uses this file, find its other name, then keep one copy of the file, with any -wal, -shm and -journal files next to it, at ${file} and start ${APP_NAME} again.`,
      );
    }
    return yield* fail(
      `The ${APP_NAME} database at ${file} is the same file as ${backup}, left by a move that did not finish. Opening it could damage the data, so ${APP_NAME} cannot start. Open the ${APP_NAME} desktop app to finish the move, or quit every app that uses these files and move both, with any -wal, -shm and -journal files next to them, into one new folder without renaming them.`,
    );
  },
);

// CLI commands open the server's database from another process; migrating behind its owner changes the schema it runs on.
const runMigrationsAsOwner = Effect.fn("SqlitePersistence.runMigrationsAsOwner")(function* () {
  // With nothing pending, runMigrations only validates the recorded history and writes nothing.
  if (!(yield* hasPendingMigrations())) return yield* runMigrations();
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: (error) =>
        Effect.fail(
          error.upstream ? error : new ServerOwnsDatabaseError({ stateDir: error.stateDir }),
        ),
    }),
    Effect.andThen(runMigrations()),
    Effect.scoped,
    outsideServiceUpdate(serverRuntimeStatePath),
  );
});

const makeLayerSetup = <E, R>(
  migrate: Effect.Effect<unknown, E, R>,
  options?: { readonly cli?: boolean },
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      const pending = yield* checkMigrations();
      yield* sql`PRAGMA foreign_keys = ON;`;
      // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
      const tables = yield* sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
      if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
      // One PRAGMA per call: a prepared statement runs only the first of several.
      yield* sql`PRAGMA journal_mode = WAL;`;
      // NORMAL syncs only at WAL checkpoints; F_FULLFSYNC flushes macOS drive caches there.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
      // 64 MiB page cache and a 256 MiB mmap window save repeated reads.
      yield* sql`PRAGMA cache_size = -64000;`;
      yield* sql`PRAGMA mmap_size = 268435456;`;
      // PASSIVE checkpoints retain peak WAL size until the last connection closes.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      // Index builds sort the entire history. Let SQLite spill to disk on the writer worker.
      if (pending) yield* sql`PRAGMA temp_store = FILE;`;
      yield* migrate;
      yield* sql`PRAGMA temp_store = MEMORY;`;
      if (options?.cli === true) {
        // A running server owns checkpoints and planner statistics. A CLI commit would otherwise
        // checkpoint the server's large WAL before the command returns.
        yield* sql`PRAGMA wal_autocheckpoint = 0;`;
        return;
      }
      // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
      // Connections cache stats; reload after deleting them.
      const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
      if (statTables.length > 0) {
        yield* sql`DELETE FROM sqlite_stat1;`;
        yield* sql`ANALYZE sqlite_schema;`;
      }
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

const makeLayerFromPath = <E, R>(
  makeSetup: (dbPath: string) => Layer.Layer<never, E, R>,
  options?: { readonly workers?: boolean },
) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

    const openError = <A>(error: A) =>
      SqlError.isSqlError(error) && isDamagedDatabase(error)
        ? damagedDatabaseError(dbPath, error)
        : error;
    const resolved = yield* fs.realPath(dbPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    // SQLite's Windows VFS keeps the WAL beside the opened path, not the link target.
    const opened = (yield* HostProcess.Platform) === "win32" ? dbPath : resolved;
    if (resolved === undefined) {
      const error = missingDatabaseError(dbPath);
      if (error) return yield* error;
    } else if (yield* fs.exists(`${opened}-wal`)) {
      yield* checkDatabaseFile(dbPath).pipe(
        // On contention the worker waits up to five seconds without blocking the event loop.
        Effect.catchIf(isDatabaseBusy, () => checkDatabaseFile(dbPath, { writerWorker: true })),
        Effect.mapError(openError),
      );
    }
    return Layer.provideMerge(
      makeSetup(dbPath),
      NodeSqliteClient.layer({
        filename: dbPath,
        ...(options?.workers === false
          ? {}
          : {
              readerWorker: true,
              // A slow disk then delays writes instead of freezing every client.
              writerWorker: true,
            }),
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(SqlClient.SqlClient, Effect.fail(openError(error))),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

export const layerMemory = Layer.provideMerge(
  layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* refuseDatabaseWithTwoNames(dbPath);
      yield* initializeV2Database(dbPath);
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

/** For CLI commands: pending migrations run only while no server owns the T3 home. */
export const layerCliConfig = makeLayerConfig(
  makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner(), { cli: true }), {
    workers: false,
  }),
);
