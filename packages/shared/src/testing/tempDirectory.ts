// @effect-diagnostics globalTimers:off - under TestClock an Effect sleep would never end.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const CLEANUP_ATTEMPTS = 50;

const pause = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)));

/**
 * A temporary directory whose removal waits for Windows to let go of its files. A Git or shell
 * process that just exited can hold them for a moment, and that failed tests that had passed.
 */
export const makeTempDirectoryScoped = Effect.fn("makeTempDirectoryScoped")(function* (options: {
  readonly prefix: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  // Its own removal runs last, and still reports a directory that stays locked.
  const directory = yield* fileSystem.makeTempDirectoryScoped(options);
  yield* Effect.addFinalizer(() =>
    fileSystem.remove(directory, { recursive: true, force: true }).pipe(
      Effect.tapError(() => pause),
      Effect.retry({
        times: CLEANUP_ATTEMPTS,
        while: (error) => error.reason._tag === "Busy",
      }),
      Effect.ignoreCause,
    ),
  );
  return directory;
});
