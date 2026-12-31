// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

/** The folder is as it was, and another process had something in it open. */
export const WORKTREE_IN_USE_EXIT_CODE = 75;

const isInUse = (cause: unknown) =>
  ["EBUSY", "EPERM", "EACCES"].includes((cause as NodeJS.ErrnoException | null)?.code ?? "");

// On Linux, a bind mount can share the worktree's device number.
function refuseMountPoints(fs: typeof NodeFS, target: string) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone worker runs before any Effect services are loaded.
  if (process.platform !== "linux") {
    if (fs.lstatSync(target).dev !== fs.lstatSync(NodePath.dirname(target)).dev)
      throw new Error(`'${target}' is on another filesystem`);
    return;
  }
  const root = fs.realpathSync(target);
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const mountPoint = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (mountPoint === root || mountPoint?.startsWith(`${root}/`))
      throw new Error(`'${mountPoint}' is a mount point`);
  }
}

// Every Btrfs subvolume, such as a snapshot, has its own device number without being a mount.
// `refuseMountPoints` tells the two apart, but only on Linux.
const isSubvolumeOrMount = (folder: NodeFS.Stats, parentDev: number) =>
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone worker runs before any Effect services are loaded.
  process.platform === "linux" && folder.dev !== parentDev;

const holdsFiles = (fs: typeof NodeFS, folder: string): boolean =>
  fs
    .readdirSync(folder, { withFileTypes: true })
    .some((entry) => !entry.isDirectory() || holdsFiles(fs, NodePath.join(folder, entry.name)));

// A mount can arrive after staging. Pin each opened directory before checking its mount ID:
// Btrfs subvolumes share that ID with their parent, while bind mounts get a different one.
function deleteAsideOnSameMount(fs: typeof NodeFS, target: string) {
  const openDirectory = (path: string) =>
    fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const mountId = (fd: number) => {
    const info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (id === undefined) throw new Error(`could not identify the mount for '${target}'`);
    return id;
  };
  const remove = (entry: string, path: string, expectedMount: string) => {
    const fd = openDirectory(entry);
    try {
      if (mountId(fd) !== expectedMount) throw new Error(`'${path}' is a mount point`);
      const directory = `/proc/self/fd/${fd}`;
      for (const child of fs.readdirSync(directory, { withFileTypes: true })) {
        const name = NodePath.join(directory, child.name);
        if (child.isDirectory()) remove(name, NodePath.join(path, child.name), expectedMount);
        else fs.unlinkSync(name);
      }
      fs.rmdirSync(entry);
    } finally {
      fs.closeSync(fd);
    }
  };
  const parent = openDirectory(NodePath.dirname(target));
  try {
    remove(`/proc/self/fd/${parent}/${NodePath.basename(target)}`, target, mountId(parent));
  } finally {
    fs.closeSync(parent);
  }
}

// Electron on Windows can refuse recursive removal of a read-only file or a hard link to a
// loaded DLL. Unlinking preserves the permissions and contents of its other hard links.
function deleteAside(fs: typeof NodeFS, target: string) {
  const unlinkFiles = (entry: string) => {
    try {
      const stat = fs.lstatSync(entry);
      if (stat.isDirectory()) {
        if (!(stat.mode & 0o200)) fs.chmodSync(entry, stat.mode | 0o200);
        for (const name of fs.readdirSync(entry)) unlinkFiles(NodePath.join(entry, name));
      } else fs.unlinkSync(entry);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  };
  const remove = () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  try {
    remove();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
    unlinkFiles(target);
    remove();
  }
  if (fs.existsSync(target)) throw new Error(`'${target}' is still there after deleting it`);
}

/** The server that asked for a removal, and what the mark it finds after a crash needs. */
export interface RemovalServer {
  readonly mark: string;
  readonly pid: number;
  /** When this process started (see `processStart`), or null when that is unknown. */
  readonly workerStart: string | null;
}

/**
 * Removes a worktree's folder, or leaves it as it was. Every file first moves into a folder beside
 * it, which `server.mark` names so `undoStoppedRemoval` can finish for a killed worker. A file that
 * cannot move, or a folder a process keeps writing into, stops that, and everything moves back.
 */
export function removeWorktreeContents(
  worktreePath: string,
  made: string[] = [],
  server?: RemovalServer,
) {
  // `made` receives every folder this makes beside the worktree, for the caller to report.
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  // A crashed server does not take this process with it, and its successor may already be undoing
  // the move. Leave the rest to that.
  const stopWithServer = () => {
    if (server === undefined) return;
    try {
      process.kill(server.pid, 0);
    } catch {
      process.exit(1);
    }
  };
  const writeMark = (aside: string) => {
    if (server === undefined) return;
    const owner = { pid: process.pid, start: server.workerStart };
    // Renamed into place, so another server never reads half a mark and takes this for stopped.
    const draft = `${server.mark}.${process.pid}`;
    try {
      fs.writeFileSync(draft, JSON.stringify({ aside, ...owner }), { flush: true });
      fs.renameSync(draft, server.mark);
    } catch (cause) {
      fs.rmSync(draft, { force: true });
      throw cause;
    }
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  // What stays aside while putting back, because another process has since taken its path.
  const blocked: string[] = [];
  let restoring = false;
  let movedWhole = false;
  // Where the files went; a full disk can add a second folder.
  const asides: string[] = [];
  const isTaken = (entry: NodeFS.Dirent, target: string) => {
    const present = fs.lstatSync(target, { throwIfNoEntry: false });
    return present !== undefined && !(entry.isDirectory() && present.isDirectory());
  };
  /** Puts a folder back as one piece, which needs no room. False when it has to go file by file. */
  const putBackWhole = (from: string, to: string) => {
    if (fs.lstatSync(to, { throwIfNoEntry: false }) !== undefined) return false;
    const { mode } = fs.statSync(from);
    // Changing a folder's parent needs write access to the folder itself.
    const readOnly = (mode & 0o200) === 0;
    let at = from;
    try {
      if (readOnly) fs.chmodSync(from, mode | 0o200);
      fs.renameSync(from, to);
      at = to;
    } catch {
      return false;
    } finally {
      if (readOnly) fs.chmodSync(at, mode);
    }
    return true;
  };
  /** Puts a file back unless its path is taken, even since `isTaken` looked. */
  const putBackFile = (source: string, target: string) => {
    try {
      fs.linkSync(source, target);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") blocked.push(source);
      // No hard links here.
      else fs.renameSync(source, target);
      return;
    }
    fs.unlinkSync(source);
  };
  const moveTree = (from: string, to: string, { mode, dev } = fs.statSync(from)) => {
    const blockedBefore = blocked.length;
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      stopWithServer();
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (restoring && entry.isDirectory() && putBackWhole(source, target)) continue;
      const folder = entry.isDirectory() ? fs.lstatSync(source) : undefined;
      // Files cannot be renamed out of a subvolume, but the subvolume itself can be renamed. One
      // without files needs neither, and an empty read-only snapshot would fail `moveWhole`.
      const whole =
        folder !== undefined && isSubvolumeOrMount(folder, dev) && holdsFiles(fs, source);
      if (restoring && (whole || isTaken(entry, target))) blocked.push(source);
      else if (whole) moveWhole(source, target);
      else if (folder) moveTree(source, target, folder);
      else if (restoring && entry.isFile()) putBackFile(source, target);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    if (blocked.length === blockedBefore) fs.rmdirSync(from);
  };
  // Deleting what moved as one piece must not stop partway, so whatever would have refused to
  // move refuses here.
  const moveWhole = (from: string, to: string) => {
    refuseMountPoints(fs, from);
    const links: string[] = [];
    // Setting the mode a path already has fails for an immutable or append-only one and for another
    // user's, such as a sticky folder. Folder access does not show that these cannot be deleted.
    const refuseProtected = (path: string, dev: number, stat = fs.lstatSync(path)) => {
      if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
      fs.chmodSync(path, stat.mode);
    };
    const inspected = new Set<string>();
    const inspect = (directory: string, parentDev?: number) => {
      const folder = fs.lstatSync(directory);
      const dev =
        parentDev === undefined || isSubvolumeOrMount(folder, parentDev) ? folder.dev : parentDev;
      refuseProtected(directory, dev, folder);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        const name = NodePath.relative(from, source);
        const path = NodePath.relative(worktreePath, source);
        if (asides[0] !== undefined && isTaken(entry, NodePath.join(asides[0], path)))
          throw new Error(`'${path}' was written again during the removal`);
        inspected.add(name);
        if (entry.isDirectory()) inspect(source, dev);
        else if (entry.isSymbolicLink()) links.push(NodePath.join(to, name));
        else refuseProtected(source, dev);
      }
    };
    inspect(from);
    stopWithServer();
    fs.renameSync(from, to);
    // Moving file by file notices what is written meanwhile, so this looks again before deleting.
    const findNew = (directory: string): string | undefined => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const source = NodePath.join(directory, entry.name);
        const name = NodePath.relative(to, source);
        const found = !inspected.has(name)
          ? name
          : entry.isDirectory()
            ? findNew(source)
            : undefined;
        if (found !== undefined) return found;
      }
      return undefined;
    };
    try {
      // A rename takes along what was mounted since the first look, and deleting would enter it.
      refuseMountPoints(fs, to);
      const written = findNew(to);
      if (written !== undefined) throw new Error(`'${written}' was written during the removal`);
    } catch (problem) {
      try {
        fs.renameSync(to, from);
      } catch (cause) {
        throw new Error(`could not put back the files moved to '${to}'`, {
          cause: new AggregateError([problem, cause]),
        });
      }
      throw problem;
    }
    movedLinks.push(...links);
    movedWhole = true;
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  refuseMountPoints(fs, worktreePath);
  try {
    try {
      asides.push(fs.mkdtempSync(prefix));
      made.push(asides[0]!);
      // Nothing has moved yet, so a full disk that has no room for the mark needs none.
      writeMark(asides[0]!);
      moveTree(worktreePath, asides[0]!);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      // A full disk has no room for new folders, but renaming what is left as one piece needs none.
      const rest = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
      made.push(rest);
      moveWhole(worktreePath, rest);
      asides.push(rest);
    }
  } catch (cause) {
    const aside = asides[0];
    try {
      restoring = true;
      if (aside !== undefined) {
        // First, because the mark is only found through it.
        const gitFile = NodePath.join(aside, ".git");
        const gitTarget = NodePath.join(worktreePath, ".git");
        if (
          fs.existsSync(worktreePath) &&
          // Not `existsSync`, which misses a link whose target is gone.
          fs.lstatSync(gitFile, { throwIfNoEntry: false }) &&
          !fs.lstatSync(gitTarget, { throwIfNoEntry: false })
        )
          fs.renameSync(gitFile, gitTarget);
        moveTree(aside, worktreePath);
      }
      if (server !== undefined) fs.rmSync(server.mark, { force: true });
      if (blocked.length > 0)
        throw new Error(
          `something else is now where these were: ${blocked.slice(0, 5).join(", ")}`,
          { cause },
        );
    } catch (restoreCause) {
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    if (!isInUse(cause)) throw cause;
    process.stderr.write(`${String(cause)}\n`);
    process.exitCode = WORKTREE_IN_USE_EXIT_CODE;
    return;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone worker runs before any Effect services are loaded.
  if (movedWhole && process.platform === "linux") {
    for (const aside of asides) refuseMountPoints(fs, aside);
    for (const aside of asides) deleteAsideOnSameMount(fs, aside);
    return;
  }
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of movedLinks) fs.unlinkSync(link);
  for (const aside of asides) deleteAside(fs, aside);
}

/** Runs in the child process. Its caller keeps only the end of stderr, so where files are goes last. */
export function runWorktreeContentsRemoval(worktreePath: string, server: RemovalServer) {
  const made: string[] = [];
  try {
    removeWorktreeContents(worktreePath, made, server);
  } catch (cause) {
    process.stderr.write(`${NodeUtil.inspect(cause)}\n`);
    const left = made.filter((folder) => process.getBuiltinModule("node:fs").existsSync(folder));
    if (left.length > 0)
      process.stderr.write(`Files of this worktree are still in: ${left.join(", ")}\n`);
    process.exitCode = 1;
  }
}
