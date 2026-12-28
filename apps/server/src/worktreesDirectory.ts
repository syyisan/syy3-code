import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import { agentPathLeadsToForeignShare } from "./workspace/foreignShareLinks.ts";

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const directories = new Set([defaultDir]);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, defaultDir, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}

// Match Git's symlink-following location: nearest real ancestor plus missing path components.
const makeRealLocation = (fileSystem: FileSystem.FileSystem, path: Path.Path) => {
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );
  return realLocation;
};

const currentWorktreesDirectories = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const { getSettings } = yield* ServerSettings.ServerSettingsService;
  return Effect.gen(function* () {
    const settings = yield* getSettings.pipe(
      Effect.orElseSucceed(() => ({ worktreesDirectory: "", previousWorktreesDirectories: [] })),
    );
    return managedWorktreesDirectories(
      settings,
      worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
  });
});

const contains = (path: Path.Path, root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
};

/** The worktrees directories a path is below, on Windows, where one may be on another share. */
export const makeWorktreesDirectoriesHolding = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = yield* currentWorktreesDirectories;
  const realLocation = makeRealLocation(fileSystem, path);
  return Effect.fnUntraced(function* (target: string) {
    const roots: Array<string> = [];
    if ((yield* HostProcess.Platform) !== "win32") return roots;
    for (const directory of yield* directories) {
      for (const root of new Set([directory, yield* realLocation(directory)])) {
        if (!contains(path, root, target)) continue;
        // A folder that is gone holds no links, and cannot be resolved.
        if (yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false)))
          roots.push(root);
      }
    }
    return roots;
  });
});

/**
 * Whether a link below the worktrees directory sends a checkout onto a share neither that
 * directory nor `repositoryPath` is on. A worktree kept elsewhere is where its owner chose.
 */
export const makeWorktreeLeadsToForeignShare = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directoriesHolding = yield* makeWorktreesDirectoriesHolding;
  return Effect.fnUntraced(
    function* (worktreePath: string, repositoryPath?: string) {
      const roots = yield* directoriesHolding(worktreePath);
      if (roots.length === 0) return false;
      return yield* agentPathLeadsToForeignShare({
        target: worktreePath,
        folders: repositoryPath === undefined ? roots : [...roots, repositoryPath],
      });
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
});

// Client paths/branches are untrusted; recreate only real paths matching managed-folder/repo/branch.
export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = yield* currentWorktreesDirectories;
  const realLocation = makeRealLocation(fileSystem, path);
  /** Resolving a path opens what its links lead to, so only the worktrees directories' shares may. */
  const mayResolve = Effect.fnUntraced(
    function* (worktreePath: string, roots: ReadonlyArray<string>) {
      if ((yield* HostProcess.Platform) !== "win32") return true;
      const present: Array<string> = [];
      for (const root of roots) {
        if (yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false)))
          present.push(root);
        // A folder that is gone holds no links, and cannot be resolved.
        else if (contains(path, root, worktreePath)) return true;
      }
      return !(yield* agentPathLeadsToForeignShare({ target: worktreePath, folders: present }));
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (worktreePath: string) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const written = yield* directories;
    const roots = yield* Effect.forEach(written, realLocation);
    if (!(yield* mayResolve(worktreePath, [...new Set([...written, ...roots])]))) return false;
    const candidate = yield* realLocation(worktreePath);
    return roots.some((root) => {
      if (isFilesystemRoot(root, path)) return false;
      const relative = path.relative(root, candidate);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
  });
});
