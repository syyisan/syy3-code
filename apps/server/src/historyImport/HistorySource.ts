// @effect-diagnostics nodeBuiltinImport:off - SQLite snapshots need file identities and synchronous copies.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { APP_NAME } from "@t3tools/shared/appIdentity";
import { databaseNameCount, incompatibleBackupPrefix } from "@t3tools/shared/databaseBackupNames";
import {
  copyDatabase,
  isOwnedByLiveServer,
  isTakenByAnotherProcess,
  verifyQuickCheck,
} from "@t3tools/shared/databaseCopy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { fileSystemBlockSize } from "../fileSystemBlockSize.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { layerEventSink } from "../orchestration-v2/runtimeLayer.ts";
import { formatDatabaseBytes } from "../persistence/DatabaseMaintenance.ts";
import { removeAbandonedCopies } from "../persistence/initializeV2Database.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

/** Newest format first: a home that holds both keeps its current history in the first. */
export const DATABASE_NAMES = ["statev2.sqlite", "state.sqlite"] as const;
const SIDECARS = ["-wal", "-journal"] as const;
const COPY_PREFIX = ".history-import-";

export class HistorySourceError extends Schema.TaggedError<HistorySourceError>()(
  "HistorySourceError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const isHistorySourceError = Schema.is(HistorySourceError);

/** A database whose threads can be imported. */
export interface HistorySource {
  readonly database: string;
  readonly attachmentsDir: string;
  /** The folders a server that uses the database can hold its lock in. */
  readonly stateDirs: ReadonlyArray<string>;
}

const isFile = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Where a database behind a link keeps its other files. The server keeps the lock and attachments
 * beside the name it opens. SQLite keeps the log beside the real file, except on Windows, where it
 * is beside the opened name, so a log there marks the name in use.
 */
export const sourceAt = (path: string, windows = NodePath.sep === "\\"): HistorySource => {
  const named = NodePath.join(NodeFS.realpathSync(NodePath.dirname(path)), NodePath.basename(path));
  const real = NodeFS.realpathSync(path);
  const stateDirs = [...new Set([named, real].map((file) => NodePath.dirname(file)))];
  const attachments = stateDirs.map((directory) => NodePath.join(directory, "attachments"));
  return {
    database:
      windows && SIDECARS.some((suffix) => NodeFS.existsSync(named + suffix)) ? named : real,
    attachmentsDir:
      attachments.find((directory) => NodeFS.existsSync(directory)) ?? attachments[0]!,
    stateDirs,
  };
};

/** Resolves a database file, or a home or data folder that holds one. */
export const resolveHistorySource = (path: string) =>
  Effect.try({
    try: () => {
      if (isFile(path)) return sourceAt(path);
      for (const directory of [NodePath.join(path, "userdata"), path]) {
        for (const name of DATABASE_NAMES) {
          const candidate = NodePath.join(directory, name);
          if (isFile(candidate)) return sourceAt(candidate);
        }
      }
      throw new HistorySourceError({ reason: `No ${APP_NAME} or T3 Code database at ${path}.` });
    },
    catch: (cause) =>
      isHistorySourceError(cause)
        ? cause
        : new HistorySourceError({ reason: `Could not read ${path}.`, cause }),
  });

/** The T3 Code home's database, and databases the desktop app set aside in this data folder. */
export const listHistorySources = (input: {
  readonly upstreamHome: string;
  readonly stateDir: string;
}) =>
  Effect.sync((): ReadonlyArray<HistorySource> => {
    const upstream = DATABASE_NAMES.map((name) =>
      NodePath.join(input.upstreamHome, "userdata", name),
    ).find(isFile);
    const setAside = (
      NodeFS.existsSync(input.stateDir) ? NodeFS.readdirSync(input.stateDir) : []
    ).filter(
      (entry) =>
        DATABASE_NAMES.some((name) => entry.startsWith(incompatibleBackupPrefix(name))) &&
        !/-(?:wal|shm|journal)$/.test(entry),
    );
    return [
      ...(upstream === undefined ? [] : [upstream]),
      ...setAside.toSorted().map((entry) => NodePath.join(input.stateDir, entry)),
    ]
      .filter(isFile)
      .map((path) => sourceAt(path));
  });

/** Changes whenever the database or its log does. */
const fingerprint = (database: string) =>
  ["", ...SIDECARS]
    .map((suffix) => {
      const info = NodeFS.statSync(database + suffix, { bigint: true, throwIfNoEntry: false });
      return info === undefined ? "-" : `${info.ino}:${info.size}:${info.mtimeNs}`;
    })
    .join("|");

export const freeBytesOf = (directory: string) => {
  const stats = NodeFS.statfsSync(directory);
  return stats.bavail * fileSystemBlockSize(stats);
};

const canRead = (path: string) => {
  try {
    NodeFS.accessSync(path, NodeFS.constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

const emptyError = (database: string) =>
  new HistorySourceError({ reason: `The database at ${database} is empty.` });

/** Copies the source with its log. Never opens the source unless a running server holds it. */
function copySource(source: HistorySource, destination: string) {
  const { database } = source;
  // SQLite finds a log by the file's name, so another name can hold newer rows this copy would miss.
  if ((databaseNameCount(database) ?? 0n) > 1n) {
    throw new HistorySourceError({
      reason: `The database at ${database} also has another name, so it may not hold all its data. Keep one copy of the file and retry.`,
    });
  }
  const bytes = ["", ...SIDECARS].reduce(
    (total, suffix) =>
      total + (NodeFS.statSync(database + suffix, { throwIfNoEntry: false })?.size ?? 0),
    0,
  );
  // The copy is upgraded in place, and an upgrade can rewrite its largest tables.
  const needed = bytes * 2;
  const free = freeBytesOf(NodePath.dirname(destination));
  if (free < needed) {
    throw new HistorySourceError({
      reason: `Reading ${database} needs ${formatDatabaseBytes(needed)} of free disk space in ${NodePath.dirname(NodePath.dirname(destination))} for a working copy, and ${formatDatabaseBytes(free)} is free.`,
    });
  }
  const isHomeDatabase = DATABASE_NAMES.some((name) => name === NodePath.basename(database));
  const before = fingerprint(database);
  const inUse = (cause?: unknown) =>
    new HistorySourceError({
      reason: `Another app changed or locked ${database} while it was being read. Quit the app that uses it, then retry.`,
      cause,
    });
  let wasLive: boolean;
  try {
    wasLive = copyDatabase({
      source: database,
      destination,
      isLive: () => isHomeDatabase && source.stateDirs.some(isOwnedByLiveServer),
      emptyError,
      sidecars: SIDECARS,
    });
  } catch (error) {
    // A file nobody may read stays that way, so quitting an app would not help.
    throw isTakenByAnotherProcess(error) && canRead(database) ? inUse(error) : error;
  }
  if (!wasLive && fingerprint(database) !== before) throw inUse();
  // A copy keeps the source's mode, and the upgrade writes to this one.
  for (const suffix of ["", ...SIDECARS]) {
    if (NodeFS.existsSync(destination + suffix)) NodeFS.chmodSync(destination + suffix, 0o600);
  }
  if (NodeFS.statSync(destination).size === 0) throw emptyError(database);
  using copy = new NodeSqlite.DatabaseSync(destination);
  verifyQuickCheck(copy, destination);
}

const layerSourceStores = Layer.mergeAll(
  ProjectionStore.layer,
  LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink)),
);

/**
 * Copies the source into a temporary folder under `workDir`, brings the copy to this build's schema, and opens it.
 * A history this build does not know fails here, before anything reads or writes a thread.
 */
export const openHistorySource = Effect.fn("HistorySource.open")(function* (
  source: HistorySource,
  workDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* removeAbandonedCopies(workDir, COPY_PREFIX).pipe(Effect.ignore({ log: true }));
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: workDir,
    prefix: `${COPY_PREFIX}${process.pid}-`,
  });
  const copy = path.join(directory, "source.sqlite");
  yield* Effect.try({
    try: () => copySource(source, copy),
    catch: (cause) =>
      isHistorySourceError(cause)
        ? cause
        : new HistorySourceError({
            reason: `Could not copy the database at ${source.database}: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
  });
  // Fresh, so these stores never share an instance with the ones of the current database.
  return yield* Layer.build(
    Layer.fresh(layerSourceStores.pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(copy)))),
  ).pipe(
    Effect.tap((context) =>
      LegacyV1ThreadImporter.LegacyV1ThreadImporter.pipe(
        Effect.flatMap((legacy) => legacy.reconcileShells),
        Effect.provide(context),
      ),
    ),
    // The copy's upgrade steps are not news about the current database.
    Effect.provide(Logger.layer([])),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.fail(
            new HistorySourceError({
              reason: `The history in ${source.database} cannot be imported, and nothing was changed. ${messageOf(Cause.squash(cause))}`,
              cause: Cause.squash(cause),
            }),
          ),
    ),
  );
});

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
