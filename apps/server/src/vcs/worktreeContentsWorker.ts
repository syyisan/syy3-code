// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The folder is as it was, and another process had something in it open. */
export const WORKTREE_IN_USE_EXIT_CODE = 75;

const isInUse = (cause: unknown) =>
  ["EBUSY", "EPERM", "EACCES"].includes((cause as NodeJS.ErrnoException | null)?.code ?? "");

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  // What stays aside while putting back, because another process has since taken its path.
  const blocked: string[] = [];
  let restoring = false;
  const isTaken = (entry: NodeFS.Dirent, target: string) => {
    const present = fs.lstatSync(target, { throwIfNoEntry: false });
    return present !== undefined && !(entry.isDirectory() && present.isDirectory());
  };
  const moveTree = (from: string, to: string) => {
    const blockedBefore = blocked.length;
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (restoring && isTaken(entry, target)) blocked.push(source);
      else if (entry.isDirectory()) moveTree(source, target);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    if (blocked.length === blockedBefore) fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
  } catch (cause) {
    try {
      restoring = true;
      moveTree(aside, worktreePath);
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
  // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
  // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
  for (const link of movedLinks) fs.unlinkSync(link);
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
}
