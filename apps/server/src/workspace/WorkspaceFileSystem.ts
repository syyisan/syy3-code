// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { isNoSpaceCause, isNoSpaceError } from "../assets/AttachmentUpload.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { windowsDeviceName } from "../windowsReservedNames.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { FileAccessRights, type RestoreAccessRights } from "./fileAccessRights.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import {
  absolutePathLeadsToForeignShare,
  findForeignShareLink,
  workspacePathLeadsToForeignShare,
} from "./foreignShareLinks.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
// A file that was opened below the read limit can grow past it while somebody types.
const SAVE_COMPARE_MAX_BYTES = 8 * PROJECT_READ_FILE_MAX_BYTES;
// Reading a file whose bytes never arrive (macOS evicted it to iCloud and the sync is stalled) holds a
// libuv pool thread until the OS answers; no timeout or interruption frees it. Two lanes leave half of
// the default four-thread pool to the rest of the server.
const FILE_READ_LANES = 2;
const FILE_READ_TIMEOUT = "10 seconds";
const decodeBase64 = Schema.decodeUnknownSync(Schema.Uint8ArrayFromBase64);

// Windows' native realpath fails with UNKNOWN on some FUSE drives (rclone over WinFsp)
// whose files open fine; Node's JS realpath walks the path with lstat and resolves them.
const realpathWithFallback = (target: string) =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });
export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    /** Holds what the file held before a save that failed and could not be undone. */
    keptPath: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  get noSpace(): boolean {
    return this.cause instanceof PlatformError.PlatformError
      ? isNoSpaceError(this.cause)
      : isNoSpaceCause(this.cause);
  }

  override get message(): string {
    if (this.keptPath !== undefined) {
      return `Saving '${this.relativePath}' stopped partway and the file could not be put back. Its previous contents are in '${this.keptPath}'.`;
    }
    if (this.noSpace) return `Not enough disk space to save '${this.relativePath}'.`;
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

class WorkspaceFileNotRestoredError extends Schema.TaggedError<WorkspaceFileNotRestoredError>()(
  "WorkspaceFileNotRestoredError",
  { keptPath: Schema.String, cause: Schema.Defect() },
) {}
const isWorkspaceFileNotRestoredError = Schema.is(WorkspaceFileNotRestoredError);

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileChangedError extends Schema.TaggedError<WorkspaceFileChangedError>()(
  "WorkspaceFileChangedError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' changed on disk and was not written: ${this.resolvedPath}`;
  }
}

export class WorkspaceReservedNameError extends Schema.TaggedError<WorkspaceReservedNameError>()(
  "WorkspaceReservedNameError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    reservedName: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create '${this.relativePath}': Windows reserves the name '${this.reservedName}' for a device. Choose another name.`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspaceFileChangedError
      | WorkspaceReservedNameError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

// Some FUSE and network drives lack chmod, fsync, or rename over a file; Windows reports UNKNOWN there.
// Not a full disk or an I/O error: a direct write empties the file first, and would then lose it.
const REPLACE_REFUSED = new Set([
  "EACCES",
  "EPERM",
  "EINVAL",
  "ENAMETOOLONG",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "UNKNOWN",
]);

const STAGED_NAME = /^\.t3-save-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
// Far longer than any save takes, also one made by another server on the same drive.
const STAGED_LEFTOVER_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Removes staged text that a crash kept from its rename. A `.bak` may be the only copy, so it stays.
 * Ages count from the file just saved, since a drive's clock can differ from this computer's. False
 * when some are too new to remove.
 */
async function removeStagedLeftovers(savedPath: string): Promise<boolean> {
  const folder = NodePath.dirname(savedPath);
  const saved = await NodeFSP.lstat(savedPath).catch(() => null);
  if (saved === null) return false;
  const names = await NodeFSP.readdir(folder).catch(() => []);
  let done = true;
  for (const name of names) {
    if (!STAGED_NAME.test(name)) continue;
    const leftover = NodePath.join(folder, name);
    const stat = await NodeFSP.lstat(leftover).catch(() => null);
    if (!stat?.isFile()) continue;
    if (saved.mtimeMs - stat.mtimeMs > STAGED_LEFTOVER_AGE_MS) {
      await NodeFSP.rm(leftover, { force: true }).catch(() => undefined);
    } else {
      done = false;
    }
  }
  return done;
}

/** Changes with every write to the file and with every file put in its place. */
async function fileVersion(filePath: string, platform: NodeJS.Platform): Promise<string | null> {
  const stat = await NodeFSP.lstat(filePath, { bigint: true }).catch(() => null);
  if (stat === null) return null;
  const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  // On Windows the desktop app moves ctime just by opening the file to write, as each save does.
  return platform === "win32" ? version : `${version}:${stat.ctimeNs}`;
}

interface StagedReplacement {
  readonly path: string;
  readonly restoreRights: RestoreAccessRights;
}

async function discardStaged({ path, restoreRights }: StagedReplacement): Promise<void> {
  const remove = () => NodeFSP.rm(path, { force: true });
  // On Windows the copied rights can forbid deleting even the copy.
  // Emptied first, since the folder's own rights may let more people read it.
  await remove()
    .catch(() => NodeFSP.truncate(path).then(restoreRights).then(remove))
    .catch(() => undefined);
}

/**
 * Writes the new text beside the file, to be renamed over it. Null when there is no file yet, or
 * when a rename would cut a hard link or change the owner or the access rights, or the drive or
 * folder does not allow it. The save then writes into the file itself, which changes none of them.
 */
async function stageReplacement(
  filePath: string,
  contents: string | Uint8Array,
  platform: NodeJS.Platform,
  rights: FileAccessRights,
): Promise<StagedReplacement | null> {
  let stat: NodeFS.Stats;
  try {
    // A rename also replaces a file that this process may not write, so opening it asks first.
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    stat = await handle.stat().finally(() => handle.close());
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.nlink > 1) return null;
  const path = NodePath.join(NodePath.dirname(filePath), `.t3-save-${NodeCrypto.randomUUID()}.tmp`);
  let staged: StagedReplacement = { path, restoreRights: async () => undefined };
  try {
    if (platform === "win32") {
      // Empty until it has the rights, since the folder's own may let more people read it.
      await (await NodeFSP.open(path, "wx")).close();
      const restoreRights = await rights.copy(filePath, path);
      if (restoreRights === null) {
        await discardStaged(staged);
        return null;
      }
      staged = { path, restoreRights };
      // Windows copies the alternate streams and attributes such as hidden along, and keeps the
      // rights. Compression and sparseness stay as the folder gives them to a new file.
      await NodeFSP.copyFile(filePath, path);
      // Only "r+" keeps them: creating the file anew drops the streams, and fails on a hidden one.
      await NodeFSP.truncate(path);
      await NodeFSP.writeFile(path, contents, { flag: "r+", flush: true });
      return staged;
    }
    await NodeFSP.writeFile(path, contents, { flag: "wx", mode: 0o600, flush: true });
    const { uid, gid } = await NodeFSP.lstat(path);
    if (uid === stat.uid && gid === stat.gid && (await rights.copy(filePath, path)) !== null) {
      await NodeFSP.chmod(path, stat.mode & 0o777);
      return staged;
    }
    await discardStaged(staged);
    return null;
  } catch (error) {
    await discardStaged(staged);
    const code = errorCode(error);
    // Another program can keep the file from being read while it still lets it be written.
    if (REPLACE_REFUSED.has(code) || (platform === "win32" && code === "EBUSY")) return null;
    throw error;
  }
}

/** Overwrites blocks in place and cuts the length last, so putting a file back needs no new space. */
async function copyContents(from: NodeFSP.FileHandle, to: NodeFSP.FileHandle): Promise<void> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await from.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    for (let done = 0; done < bytesRead;) {
      done += (await to.write(buffer, done, bytesRead - done, position + done)).bytesWritten;
    }
    position += bytesRead;
  }
  await to.truncate(position);
  await flush(to);
}

/** Some drives report a full disk only here, and some have no flush at all. */
async function flush(handle: NodeFSP.FileHandle): Promise<void> {
  await handle.sync().catch((error) => {
    if (!REPLACE_REFUSED.has(errorCode(error))) throw error;
  });
}

interface KeptContents {
  readonly path: string;
  readonly handle: NodeFSP.FileHandle;
  readonly restoreRights: RestoreAccessRights;
}

// Nobody may read the copy, which can outlive a crash, who cannot read the file. Windows has no mode
// for that, so rights come first and text second. Where none can be set, the copy goes to the
// temporary folder in the user's own profile: refusing would end all saving on such a drive.
/** Copies what the file holds beside it, or to the temporary folder when its own takes no files. */
async function keepContents(
  filePath: string,
  file: NodeFSP.FileHandle,
  platform: NodeJS.Platform,
  rights: FileAccessRights,
): Promise<KeptContents> {
  const unchanged: RestoreAccessRights = async () => undefined;
  // A new file each time: a call that was given up on may still change the rights of the last one.
  const keepIn = async (
    folder: string,
    protect: (path: string) => Promise<RestoreAccessRights | null>,
  ): Promise<KeptContents | null> => {
    const path = NodePath.join(folder, `.t3-save-${NodeCrypto.randomUUID()}.bak`);
    const handle = await NodeFSP.open(path, "wx+", 0o600);
    let kept: KeptContents = { path, handle, restoreRights: unchanged };
    try {
      const restoreRights = await protect(path);
      if (restoreRights === null) {
        await discardContents(kept);
        return null;
      }
      kept = { path, handle, restoreRights };
      await copyContents(file, handle);
      return kept;
    } catch (error) {
      await discardContents(kept);
      throw error;
    }
  };
  const restrict = async (path: string) =>
    (await rights.restrictToOwner(path)) ? unchanged : null;
  const folder = NodePath.dirname(filePath);
  try {
    const kept =
      platform === "win32"
        ? ((await keepIn(folder, (path) => rights.copy(filePath, path))) ??
          (await keepIn(folder, restrict)))
        : await keepIn(folder, async () => unchanged);
    if (kept !== null) return kept;
  } catch (error) {
    const code = errorCode(error);
    if (!REPLACE_REFUSED.has(code) && code !== "EROFS") throw error;
  }
  const kept = await keepIn(NodeOS.tmpdir(), async (path) => {
    if (platform === "win32") await restrict(path);
    return unchanged;
  });
  return kept!;
}

async function discardContents({ path, handle, restoreRights }: KeptContents): Promise<void> {
  // Emptied first, as the rights may have to be widened to delete it.
  await handle.truncate().catch(() => undefined);
  await handle.close().catch(() => undefined);
  const remove = () => NodeFSP.rm(path, { force: true });
  await remove()
    .catch(() => restoreRights().then(remove))
    .catch(() => undefined);
}

/** Writes into the file itself, which keeps its links and owner, and puts it back on a failure. */
async function overwrite(
  file: NodeFSP.FileHandle,
  contents: string | Uint8Array,
  kept: KeptContents | null,
): Promise<void> {
  try {
    await file.writeFile(contents);
    await file.truncate(Buffer.byteLength(contents));
    await flush(file);
  } catch (error) {
    if (kept === null) throw error;
    try {
      await copyContents(kept.handle, file);
    } catch (restoreError) {
      await kept.handle.close().catch(() => undefined);
      throw new WorkspaceFileNotRestoredError({
        keptPath: kept.path,
        cause: new AggregateError([error, restoreError]),
      });
    }
    await discardContents(kept);
    throw error;
  }
  if (kept !== null) await discardContents(kept);
}

/** Tells whether this call made the file, since only then may a failed save remove it. */
async function openForSave(filePath: string, mayCreate: boolean) {
  // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
  const flags = NodeFS.constants.O_RDWR | (NodeFS.constants.O_NOFOLLOW ?? 0);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { handle: await NodeFSP.open(filePath, flags), created: false };
    } catch (error) {
      if (!mayCreate || errorCode(error) !== "ENOENT") throw error;
    }
    try {
      const create = flags | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL;
      return { handle: await NodeFSP.open(filePath, create), created: true };
    } catch (error) {
      // Another program placed a file in between.
      if (errorCode(error) !== "EEXIST" || attempt > 0) throw error;
    }
  }
}

/** Removes the file `handle` made, unless another one has taken its place. */
async function removeCreated(filePath: string, handle: NodeFSP.FileHandle): Promise<void> {
  try {
    const own = await handle.stat({ bigint: true });
    const found = await NodeFSP.lstat(filePath, { bigint: true });
    // Some drives give no file numbers.
    if (own.ino === 0n) return;
    if (found.ino === own.ino && found.dev === own.dev) await NodeFSP.rm(filePath);
  } catch {
    // The save already failed, and that is the error to report.
  }
}

/** False, with the file left alone, when it no longer has the expected version. */
async function saveFile(
  filePath: string,
  contents: string | Uint8Array,
  expectedVersion: string | null,
  platform: NodeJS.Platform,
  rights: FileAccessRights,
): Promise<boolean> {
  const isExpected = async () =>
    expectedVersion === null || (await fileVersion(filePath, platform)) === expectedVersion;
  const staged = await stageReplacement(filePath, contents, platform, rights);
  try {
    if (!(await isExpected())) return false;
    if (staged !== null) {
      try {
        await NodeFSP.rename(staged.path, filePath);
        return true;
      } catch (error) {
        // Windows refuses while another program has the file open, Linux when it is a mount point.
        const code = errorCode(error);
        if (!REPLACE_REFUSED.has(code) && code !== "EBUSY" && code !== "EXDEV") throw error;
      }
      if (!(await isExpected())) return false;
    }
    let opened: Awaited<ReturnType<typeof openForSave>>;
    try {
      opened = await openForSave(filePath, expectedVersion === null);
    } catch (error) {
      if (expectedVersion !== null && errorCode(error) === "ENOENT") return false;
      throw error;
    }
    const { handle, created } = opened;
    try {
      const stat = await handle.stat();
      const kept =
        stat.isFile() && stat.size > 0
          ? await keepContents(filePath, handle, platform, rights)
          : null;
      if (!(await isExpected())) {
        if (kept !== null) await discardContents(kept);
        return false;
      }
      await overwrite(handle, contents, kept);
    } catch (error) {
      if (created) await removeCreated(filePath, handle);
      throw error;
    } finally {
      await handle.close();
    }
    return true;
  } finally {
    if (staged !== null) await discardStaged(staged);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const absolutePathTouchesForeignShare = (target: string, workspaceRoot?: string) =>
    absolutePathLeadsToForeignShare(target, workspaceRoot).pipe(
      Effect.provideService(Path.Path, path),
    );

  const readLanes = yield* Semaphore.make(FILE_READ_LANES);

  // The read runs detached, so one the caller stopped waiting for keeps its lane until the OS call returns.
  const inReadLane = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(readLanes.take(1)).pipe(
        Effect.andThen(Effect.forkDetach(Effect.ensuring(read, readLanes.release(1)))),
        Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
      ),
    ).pipe(Effect.timeout(FILE_READ_TIMEOUT));

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (
      !path.isAbsolute(expandedPath) ||
      isNetworkPath(expandedPath) ||
      (yield* absolutePathTouchesForeignShare(expandedPath))
    ) {
      return null;
    }
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* inReadLane(
        Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(
              expandedPath,
              NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
            );
            try {
              if (!(await handle.stat()).isFile()) return undefined;
              const buffer = Buffer.alloc(512);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              return fileHeaderMimeType(buffer.subarray(0, bytesRead));
            } finally {
              await handle.close();
            }
          },
          catch: () => undefined,
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(WorkspacePaths.isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * `filesystem:read` covers the whole OS account, so a workspace-relative path
   * may follow a link out of the root, and an absolute or `~/` path reads a host
   * file in place. A network path must stay inside the root, since Windows signs
   * in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      if (yield* absolutePathTouchesForeignShare(hostPath, input.cwd)) {
        return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
        });
      }
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => realpathWithFallback(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath, outsideRoot: false };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => realpathWithFallback(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null, outsideRoot: false };
    }
    const toTargetError = (cause: unknown) =>
      new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: target.absolutePath,
        operationPath: target.absolutePath,
        operation: "realpath-target",
        cause,
      });
    const refuseShare = (resolvedPath: string) =>
      new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath,
      });
    const platform = yield* HostProcess.Platform;
    // Realpath would already sign in to a share, so links are read first.
    const shareLink = yield* Effect.tryPromise({
      try: () =>
        findForeignShareLink({
          path,
          platform,
          // Windows resolves a relative link from where the workspace really is.
          from: realWorkspaceRoot,
          target: path.join(
            realWorkspaceRoot,
            path.relative(path.resolve(input.cwd), target.absolutePath),
          ),
          trustedRoots: [realWorkspaceRoot],
          linkedRoot: { written: path.resolve(input.cwd), real: realWorkspaceRoot },
        }),
      catch: toTargetError,
    });
    if (shareLink !== null) return yield* refuseShare(shareLink);
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await realpathWithFallback(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: toTargetError,
    });
    // A link out of the workspace reads like an absolute path would; writes still refuse it.
    const outsideRoot = !isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath);
    if (outsideRoot && isNetworkPath(resolved.realTargetPath)) {
      return yield* refuseShare(resolved.realTargetPath);
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
      outsideRoot,
    };
  });

  const readTarget = Effect.fn("WorkspaceFileSystem.readTarget")(function* (
    input: ProjectReadFileInput,
    target: Effect.Success<ReturnType<typeof resolveReadTarget>>,
    maxBytes: number,
  ) {
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    const read = Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) return absentResult;
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, maxBytes);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const fileBytes = buffer.subarray(0, offset);
          const truncated = stat.size > maxBytes;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          const base64 = input.encoding === "base64";
          if (!base64 && fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              base64
                ? fileBytes.toString("base64")
                : new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, {
                    stream: truncated,
                  }),
            catch: binaryFileError,
          });
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: truncated ? stat.size : offset,
            truncated,
            ...(target.outsideRoot ? { readOnly: true } : {}),
          };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
    return yield* inReadLane(read).pipe(
      Effect.catchTags({
        TimeoutError: (cause) =>
          Effect.fail(
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            }),
          ),
      }),
    );
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    return yield* readTarget(input, target, PROJECT_READ_FILE_MAX_BYTES);
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: ProjectWriteFileInput,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const workspaceRoot = path.resolve(input.cwd);
    // Registration comes before resolving the workspace or walking its links.
    yield* knownWorkspaces.assertContains(input.cwd);

    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(workspaceRoot),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // The links down to the workspace are the user's own; one below it may not lead onto a share.
    const leadsToShare = yield* workspacePathLeadsToForeignShare({
      target: target.absolutePath,
      workspaceRoot,
      canonicalRoot: realWorkspaceRoot,
    }).pipe(Effect.provideService(Path.Path, path));
    if (leadsToShare) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: target.absolutePath,
      });
    }

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const { realTargetPath, exists } = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return {
              realTargetPath: path.join(
                await NodeFSP.realpath(candidate),
                ...segments.slice(depth),
              ),
              exists: depth === segments.length,
            };
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return { realTargetPath: path.join(realWorkspaceRoot, ...segments), exists: false };
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    // A file that is already there stays editable, and a save with revisions never makes one.
    if (!exists && input.ifRevisions === undefined && (yield* HostProcess.Platform) === "win32") {
      const reservedName = [
        ...segments,
        ...path.relative(realWorkspaceRoot, realTargetPath).split(path.sep),
      ].find((segment) => windowsDeviceName(segment) !== null);
      if (reservedName !== undefined) {
        return yield* new WorkspaceReservedNameError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          reservedName,
        });
      }
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const accessRights = yield* FileAccessRights;
  const sweptFolders = new Set<string>();
  const writeTarget = Effect.fn("WorkspaceFileSystem.writeTarget")(function* (
    input: ProjectWriteFileInput,
    target: { readonly relativePath: string; readonly realTargetPath: string },
    replacesFile: boolean,
  ) {
    const realTargetPath = target.realTargetPath;
    const platform = yield* HostProcess.Platform;
    // Taken before anything is read, so a later change shows up as another version.
    const expectedVersion =
      input.ifRevisions === undefined
        ? null
        : yield* Effect.promise(() => fileVersion(realTargetPath, platform));
    const base64 = input.encoding === "base64";
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const keepsBom =
      !base64 &&
      replacesFile &&
      !input.contents.startsWith(UTF8_BOM) &&
      (yield* Effect.promise(() => startsWithUtf8Bom(realTargetPath)));
    const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;

    const changedError = new WorkspaceFileChangedError({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
      resolvedPath: realTargetPath,
    });
    if (input.ifRevisions !== undefined) {
      // The text to write is fine too: another client, or a save whose answer got lost, wrote it.
      const accepted = [...input.ifRevisions, fileContentRevision(input.contents)];
      const expected = yield* readTarget(
        { ...input, allowMissing: true },
        { ...target, outsideRoot: false },
        SAVE_COMPARE_MAX_BYTES,
      ).pipe(
        Effect.map(
          (disk: ProjectReadFileResult) =>
            disk.exists !== false &&
            !disk.truncated &&
            accepted.includes(fileContentRevision(disk.contents)),
        ),
        Effect.catchTags({
          WorkspaceBinaryFileError: () => Effect.succeed(false),
          WorkspacePathNotFileError: () => Effect.succeed(false),
        }),
      );
      if (!expected || expectedVersion === null) return yield* changedError;
    }

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    const data = base64 ? decodeBase64(input.contents) : contents;
    const saved = yield* Effect.tryPromise({
      try: () => saveFile(realTargetPath, data, expectedVersion, platform, accessRights),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath: realTargetPath,
          operation: "write-file",
          ...(isWorkspaceFileNotRestoredError(cause) ? { keptPath: cause.keptPath } : {}),
          cause,
        }),
      // An interrupted write goes on in the OS, so the lock is kept until it is done.
    }).pipe(Effect.uninterruptible);
    if (!saved) return yield* changedError;
    const folder = path.dirname(realTargetPath);
    // Once per folder and run, since autosave comes here every few keystrokes.
    if (!sweptFolders.has(folder)) {
      if (yield* Effect.promise(() => removeStagedLeftovers(realTargetPath))) {
        sweptFolders.add(folder);
      }
    }
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return { relativePath: target.relativePath };
  });

  // One at a time per file: two saves made from the same text must not both replace it. Hard links
  // are one file under several paths, so those saves also take turns on the inode. The path lock
  // always comes first, so the two cannot deadlock.
  const writeLocks = yield* KeyedLock.make<string>();
  const inodeLocks = yield* KeyedLock.make<string>();
  const saveTarget = Effect.fn("WorkspaceFileSystem.saveTarget")(function* (
    input: ProjectWriteFileInput,
    target: { readonly relativePath: string; readonly realTargetPath: string },
  ) {
    const info = yield* fileSystem.stat(target.realTargetPath).pipe(Effect.option);
    const write = writeTarget(input, target, Option.isSome(info));
    if (Option.isNone(info)) return yield* write;
    const { dev, ino, nlink } = info.value;
    if (Option.isNone(ino) || Option.getOrElse(nlink, () => 1n) <= 1n) return yield* write;
    return yield* inodeLocks.withLock(`${dev}:${ino.value}`, write);
  });
  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    const target = yield* resolveWriteTarget(input);
    const save = writeLocks.withLock(target.realTargetPath, saveTarget(input, target));
    // Runs detached, so a client that disconnects does not wait for a disk that hangs. Until the
    // write starts, its interrupt still stops the save.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.forkDetach(save).pipe(
        Effect.flatMap((fiber) =>
          restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() => Effect.forkDetach(Fiber.interrupt(fiber))),
          ),
        ),
      ),
    );
  });

  return WorkspaceFileSystem.of({ getMetadata, readFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
