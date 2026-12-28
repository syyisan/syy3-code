import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * User work that lives inside the app's own data home, so a complete uninstall deletes it.
 * Folder names match the server's `namedProjectsRoot`, `scratchFolderRoot` and `worktreesDir`.
 */
export const findAppHomeWork = Effect.fn("appHomeWork.find")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = Effect.fnUntraced(function* (name: "projects" | "scratch" | "worktrees") {
    const folderPath = path.resolve(baseDir, name);
    const names = yield* fs
      .readDirectory(folderPath)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    // macOS and file managers leave files such as .DS_Store beside the real folders.
    const count = names.filter((entry) => !entry.startsWith(".")).length;
    return count === 0 ? null : { path: folderPath, count };
  });
  const worktrees = yield* folder("worktrees");
  return {
    projects: yield* folder("projects"),
    scratch: yield* folder("scratch"),
    // Its direct children are repositories, not worktrees, so their number would mislead.
    worktreesPath: worktrees?.path ?? null,
  };
});
