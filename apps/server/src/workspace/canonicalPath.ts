// @effect-diagnostics nodeBuiltinImport:off - FileSystem has only the native realpath.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const realpathLikeFileSystem = (filePath: string) =>
  new Promise<string>((resolve, reject) => {
    NodeFS.realpath(filePath, (error, resolved) => (error ? reject(error) : resolve(resolved)));
  });

/** Null when the path cannot be resolved. */
const realPathWithoutNativeResolver = (filePath: string) =>
  Effect.promise(() => realpathLikeFileSystem(filePath).catch(() => null));

// Windows' native realpath returns ENOENT on drives without a mount-manager name
// (some USB and RAM-disk drivers), and UNKNOWN on some FUSE drives (rclone over
// WinFsp), although the file is readable.
export const canonicalPath = Effect.fn("canonicalPath")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" || error.reason._tag === "Unknown",
      (error) =>
        realPathWithoutNativeResolver(filePath).pipe(
          Effect.filterOrFail(
            (resolved): resolved is string => resolved !== null,
            () => error,
          ),
        ),
    ),
  );
});
