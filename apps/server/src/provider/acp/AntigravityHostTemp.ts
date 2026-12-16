// Windows `%TEMP%` sweep for stale Antigravity `_MEI*` extraction folders. Kept apart from
// the driver and the session files, which upstream changes often, so merges stay small.
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { warnRuntimeTempLeftovers } from "./AntigravitySessionFiles.ts";

const HOST_TEMP_MEI_PATTERN = /^_MEI[A-Za-z0-9]+$/u;
const HOST_TEMP_RETIRED_PREFIX = "t3-antigravity-mei-retired-";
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

// True only when the entry is positively a plain path. Links and entries whose type cannot be
// determined (EACCES, NotFound from an unreadable reparse point, ...) are all treated as
// "do not touch" so they are never deleted.
// Untraced: called per candidate entry inside retireAntigravityHostTempDirs.
const isPlainEntry = Effect.fnUntraced(function* (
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

const isAntigravityExtractionDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  let current = directory;
  for (const segment of ANTIGRAVITY_MEI_MARKER_SEGMENTS) {
    current = path.join(current, segment);
    if (!(yield* isPlainEntry(fs, path, current))) return false;
  }
  const markerInfo = yield* fs.stat(current).pipe(Effect.option);
  return Option.isSome(markerInfo) && markerInfo.value.type === "Directory";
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
    const retiredPaths: Array<string> = [];
    let retireFailed = false;
    for (const entry of entries) {
      const entryPath = path.join(tempDirectory, entry);
      if (entry.startsWith(HOST_TEMP_RETIRED_PREFIX)) {
        if (yield* isPlainEntry(fs, path, entryPath)) {
          retiredPaths.push(entryPath);
        }
        continue;
      }
      if (!HOST_TEMP_MEI_PATTERN.test(entry)) continue;
      if (!(yield* isPlainEntry(fs, path, entryPath))) continue;
      const info = yield* fs.stat(entryPath).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Directory") continue;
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
      if (retired) {
        retiredPaths.push(retiredPath);
      }
    }
    return Effect.forEach(retiredPaths, (target) =>
      fs.remove(target, { recursive: true, force: true }).pipe(
        Effect.as(true),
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

// Windows paths compare case-insensitively. Untraced: runs per TEMP/TMP value on every create.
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
  const key = root.toLowerCase();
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
