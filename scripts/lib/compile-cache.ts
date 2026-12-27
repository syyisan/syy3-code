// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- The desktop and CLI enable caching before importing Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const maxIdleMs = 14 * 24 * 60 * 60 * 1_000;
const engineDirectory = /^v\d+\.\d+\.\d+-\w+-[a-f0-9]+(?:-\d+)?$/;
const groupEntries = {
  // Installations, by hashed path.
  server: /^[a-f0-9]{1,8}$/,
  // App versions: a standalone executable's path changes with each one, and Node keys entries by path.
  cli: /^\d+\.\d+\.\d+[\w.+-]*$/,
};
type CacheGroup = keyof typeof groupEntries;

async function pruneEngines(directory: string, active: string, now: Date) {
  const cutoff = now.getTime() - maxIdleMs;
  const names = await NodeFSP.readdir(directory).catch(() => []);
  for (const name of names) {
    if (!engineDirectory.test(name)) continue;
    const candidate = NodePath.join(directory, name);
    try {
      const stat = await NodeFSP.lstat(candidate);
      if (!stat.isDirectory()) continue;
      if (candidate === active) {
        // Cache hits leave the directory mtime unchanged.
        await NodeFSP.utimes(active, now, now);
      } else if (stat.mtimeMs < cutoff) {
        await NodeFSP.rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another launch may have removed this cache.
    }
  }
}

async function maintainCompileCache(root: string, active: string, group?: CacheGroup) {
  if (!(await NodeFSP.lstat(root)).isDirectory()) return;
  const now = new Date();
  // Older CLIs and the desktop app keep their engines directly under the root.
  if (group !== "server") await pruneEngines(root, active, now);
  if (!group) return;

  const groupDirectory = NodePath.join(root, group);
  if (!(await NodeFSP.lstat(groupDirectory)).isDirectory()) return;
  for (const entry of await NodeFSP.readdir(groupDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !groupEntries[group].test(entry.name)) continue;
    const directory = NodePath.join(groupDirectory, entry.name);
    await pruneEngines(directory, active, now);
    if (group === "cli" && directory !== NodePath.dirname(active)) {
      // Fails, as intended, while the version still has a cache.
      await NodeFSP.rmdir(directory).catch(() => {});
    }
  }
}

/** Caches in `root`, or in `root/<group>/<name>` when a group is given. */
export function enableRuntimeCompileCache(
  root: string,
  nested?: { readonly group: CacheGroup; readonly name: string },
) {
  const directory = nested ? NodePath.join(root, nested.group, nested.name) : root;
  const result = NodeModule.enableCompileCache(
    nested?.group === "server" ? { directory, portable: true } : directory,
  );
  const active = NodeModule.getCompileCacheDir();
  // NODE_COMPILE_CACHE can enable this directory or an unrelated one before startup.
  if (active && !process.env.APPIMAGE && NodePath.dirname(active) === NodePath.resolve(directory)) {
    void maintainCompileCache(NodePath.resolve(root), active, nested?.group).catch(() => {});
  }
  return result.status === NodeModule.constants.compileCacheStatus.ENABLED ? active : undefined;
}
