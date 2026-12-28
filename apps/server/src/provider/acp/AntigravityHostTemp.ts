// Windows `%TEMP%` sweep for stale Antigravity `_MEI*` extraction folders. Kept apart from
// the driver and the session files, which upstream changes often, so merges stay small.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";
import { warnRuntimeTempLeftovers } from "./AntigravitySessionFiles.ts";
import { isPlainWindowsDirectory, WindowsFileAttributes } from "./windowsFileAttributes.ts";

const HOST_TEMP_MEI_PATTERN = /^_MEI[A-Za-z0-9]+$/u;
const HOST_TEMP_RETIRED_PREFIX = "t3-antigravity-mei-retired-";
const HOST_TEMP_RETIRED_PATTERN =
  /^t3-antigravity-mei-retired-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const HOST_TEMP_STALE_AFTER_MS = 10 * 60 * 1_000;
const ANTIGRAVITY_MEI_MARKER_SEGMENTS = [
  "google3",
  "cloud",
  "developer_experience",
  "antigravity_extensions",
] as const;

const comparablePath = (path: Path.Path, value: string) =>
  path.sep === "\\" ? value.toLowerCase() : value;

// Node reports readlink on a non-link as EINVAL, which Effect surfaces as reason "Unknown".
// libuv also maps Windows reparse points it cannot read as links (volume mount points) to EINVAL.
const isInvalidArgumentError = (error: PlatformError.PlatformError) =>
  error.reason._tag === "Unknown" &&
  typeof error.reason.cause === "object" &&
  error.reason.cause !== null &&
  "code" in error.reason.cause &&
  error.reason.cause.code === "EINVAL";

const resolvesToItself = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  return yield* fs.readLink(target).pipe(
    Effect.as(false),
    Effect.catch((error) =>
      isInvalidArgumentError(error)
        ? // A reparse point readlink cannot describe still resolves elsewhere; a plain entry stays put.
          Effect.all([fs.realPath(target), fs.realPath(path.dirname(target))]).pipe(
            Effect.map(
              ([resolved, parent]) =>
                comparablePath(path, resolved) ===
                comparablePath(path, path.join(parent, path.basename(target))),
            ),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false),
    ),
  );
});

// True only when the entry is positively a plain directory. Links and entries whose type cannot be
// determined (EACCES, NotFound from an unreadable reparse point, ...) are all treated as
// "do not touch". Only the Windows attributes show a reparse point that keeps its own path.
// Untraced: called per candidate entry inside retireAntigravityHostTempDirs.
const isPlainDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  if (!(yield* resolvesToItself(fs, path, target))) return false;
  if ((yield* HostProcess.Platform) === "win32") {
    const readAttributes = yield* WindowsFileAttributes;
    if (!isPlainWindowsDirectory(readAttributes(target))) return false;
  }
  const info = yield* fs.stat(target).pipe(Effect.option);
  return Option.isSome(info) && info.value.type === "Directory";
});

/**
 * What a directory is, whatever its name; undefined where the volume gives no usable file ID.
 * The creation time tells it from a later directory that got a deleted one's ID.
 */
const directoryIdentity = (fs: FileSystem.FileSystem, target: string) =>
  fs.lstat(target).pipe(
    Effect.map((info) =>
      info.type === "Directory" && Option.isSome(info.ino) && info.ino.value !== 0n
        ? `${info.dev}:${info.ino.value}:${Option.getOrUndefined(info.birthtime)?.getTime()}`
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );

const isAntigravityExtractionDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  let current = directory;
  for (const segment of ANTIGRAVITY_MEI_MARKER_SEGMENTS) {
    current = path.join(current, segment);
    if (!(yield* isPlainDirectory(fs, path, current))) return false;
  }
  return true;
});

const MARKER_ROOT = ANTIGRAVITY_MEI_MARKER_SEGMENTS[0];

// A deletion cut short can leave only part of the marker, which removeRetiredDir deletes last.
const isRetiredExtractionDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  if (!HOST_TEMP_RETIRED_PATTERN.test(path.basename(directory))) return false;
  if (!(yield* isPlainDirectory(fs, path, directory))) return false;
  if (yield* isAntigravityExtractionDir(fs, path, directory)) return true;
  const entries = yield* fs.readDirectory(directory).pipe(Effect.option);
  if (Option.isNone(entries) || entries.value.some((entry) => entry !== MARKER_ROOT)) return false;
  return (
    entries.value.length === 0 ||
    (yield* isPlainDirectory(fs, path, path.join(directory, MARKER_ROOT)))
  );
});

/** Deletes the emptied folder. A reference, so a test can see when a sweep ends. */
export const RemoveEmptyDirectory = Context.Reference(
  "t3/provider/acp/AntigravityHostTemp/RemoveEmptyDirectory",
  { defaultValue: () => removeEmptyDirectory },
);

interface RetiredDir {
  readonly path: string;
  readonly identity: string;
}

/**
 * Deletes a retired folder, unless something else has taken its path since it was checked.
 * False when the folder is not empty after all: a file arrived late, or Windows still holds one.
 */
const removeRetiredDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  retired: RetiredDir,
) {
  const isUnchanged = Effect.gen(function* () {
    return (
      (yield* directoryIdentity(fs, retired.path)) === retired.identity &&
      (yield* isPlainDirectory(fs, path, retired.path))
    );
  });
  if (!(yield* isUnchanged)) return true;
  const entries = yield* fs.readDirectory(retired.path);
  // Checked before each deletion: a large one takes long enough for the path to change hands.
  for (const entry of entries) {
    if (entry === MARKER_ROOT) continue;
    if (!(yield* isUnchanged)) return true;
    yield* fs.remove(path.join(retired.path, entry), { recursive: true, force: true });
  }
  if (!(yield* isUnchanged)) return true;
  yield* fs.remove(path.join(retired.path, MARKER_ROOT), { recursive: true, force: true });
  if (!(yield* isUnchanged)) return true;
  // Never recursive: a folder that takes the path after the check keeps its contents.
  const removeEmpty = yield* RemoveEmptyDirectory;
  return yield* removeEmpty(retired.path);
});

/**
 * Windows host `%TEMP%` sweep for stale Antigravity `_MEI*` folders; rename skips in-use ones.
 * The returned removal resolves to whether the sweep finished, so callers can retry one that did not.
 * `tempDirectory` must be resolved by the caller: it is used as given, never re-resolved, so an
 * alias or ancestor swap cannot redirect the sweep.
 */
export const retireAntigravityHostTempDirs = Effect.fn("retireAntigravityHostTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const now = yield* Clock.currentTimeMillis;
    const entries = yield* fs
      .readDirectory(tempDirectory)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([] as Array<string>)),
      );
    const retiredDirs: Array<RetiredDir> = [];
    let retireFailed = false;
    for (const entry of entries) {
      const entryPath = path.join(tempDirectory, entry);
      if (entry.startsWith(HOST_TEMP_RETIRED_PREFIX)) {
        const identity = yield* directoryIdentity(fs, entryPath);
        if (identity !== undefined && (yield* isRetiredExtractionDir(fs, path, entryPath))) {
          retiredDirs.push({ path: entryPath, identity });
        }
        continue;
      }
      if (!HOST_TEMP_MEI_PATTERN.test(entry)) continue;
      const identity = yield* directoryIdentity(fs, entryPath);
      if (identity === undefined || !(yield* isPlainDirectory(fs, path, entryPath))) continue;
      const info = yield* fs.stat(entryPath).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const modifiedAt = Option.match(info.value.mtime, {
        onNone: () => now,
        onSome: (date) => date.getTime(),
      });
      if (now - modifiedAt < HOST_TEMP_STALE_AFTER_MS) continue;
      if (!(yield* isAntigravityExtractionDir(fs, path, entryPath))) continue;
      // Atomic rename fails on Windows if any process still maps a DLL or holds a handle inside,
      // preventing partial deletion of live extracted data files.
      const retiredPath = path.join(
        tempDirectory,
        `${HOST_TEMP_RETIRED_PREFIX}${yield* random.uuidV4()}`,
      );
      const retired = yield* fs.rename(entryPath, retiredPath).pipe(
        Effect.as(true),
        // Already gone, or in use by a live instance: nothing to retry now, not a failed sweep.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
        Effect.catchReason("PlatformError", "Busy", () => Effect.succeed(false)),
        Effect.catch((error) =>
          Effect.logWarning("Could not retire leftover Antigravity host temp directory.", {
            directory: entry,
            reason: error._tag === "PlatformError" ? error.reason._tag : "Unknown",
          }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                retireFailed = true;
                return false;
              }),
            ),
          ),
        ),
      );
      if (!retired) continue;
      if ((yield* directoryIdentity(fs, retiredPath)) === identity) {
        retiredDirs.push({ path: retiredPath, identity });
        continue;
      }
      // Something else took the path after the checks, so it goes back under its own name.
      yield* fs.rename(retiredPath, entryPath).pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not put back a folder that was not Antigravity's.", {
            directory: path.basename(retiredPath),
          }),
        ),
      );
    }
    return Effect.forEach(retiredDirs, (retired) =>
      removeRetiredDir(fs, path, retired).pipe(
        Effect.tap((removed) => (removed ? Effect.void : warnRuntimeTempLeftovers)),
        Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(false))),
      ),
    ).pipe(Effect.map((outcomes) => !retireFailed && outcomes.every(Boolean)));
  },
  Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(Effect.succeed(false)))),
);

function windowsHostTempCandidates(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper !== "TEMP" && upper !== "TMP") continue;
    const trimmed = value?.trim();
    if (trimmed) candidates.push(trimmed);
  }
  return candidates;
}

// Several Antigravity instances share one `%TEMP%`, and TEMP/TMP may name it as an 8.3 short path
// and a long path. A folder counts as done only after its sweep finished; one that failed or was
// interrupted (instance closed mid-delete) is released so the next instance reclaims the leftovers.
const hostTempSweeps = { running: new Set<string>(), done: new Set<string>() };

// Untraced: runs per TEMP/TMP value on every create.
const sweepHostTempDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  random: SecureRandom.SecureRandom["Service"],
  directory: string,
) {
  // Resolved once: the key, the scan, the retire and the delete all use this same root.
  const resolved = yield* fileSystem.realPath(directory).pipe(Effect.option);
  if (Option.isNone(resolved)) return;
  const root = resolved.value;
  // Names can differ for one folder (a share's aliases) or match for two (case-sensitive folders).
  const key = (yield* directoryIdentity(fileSystem, root)) ?? root;
  if (hostTempSweeps.done.has(key) || hostTempSweeps.running.has(key)) return;
  // Releases at most once so a closing instance cannot free a key a later instance now holds.
  let owned = false;
  const release = Effect.sync(() => {
    if (!owned) return;
    owned = false;
    hostTempSweeps.running.delete(key);
  });
  // Taking the key and registering its release are one uninterruptible step, so an interrupt
  // cannot land between them and leak the key. Only the scan itself stays interruptible.
  const removeRetired = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      hostTempSweeps.running.add(key);
      owned = true;
      yield* Effect.addFinalizer(() => release);
      return yield* restore(
        retireAntigravityHostTempDirs(root).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.onError(() => release),
        ),
      );
    }),
  );
  yield* Effect.forkScoped(
    removeRetired.pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          if (owned && Exit.isSuccess(exit) && exit.value) hostTempSweeps.done.add(key);
          return release;
        }),
      ),
    ),
  );
});

/** Starts the stale `_MEI*` sweep for every `TEMP`/`TMP` folder `env` names; the caller's scope owns it. */
export const sweepAntigravityHostTemp = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  random: SecureRandom.SecureRandom["Service"],
  env: NodeJS.ProcessEnv,
) {
  for (const directory of windowsHostTempCandidates(env)) {
    yield* sweepHostTempDirectory(fileSystem, path, random, directory);
  }
});
