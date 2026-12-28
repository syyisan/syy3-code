// @effect-diagnostics nodeBuiltinImport:off - the last look and the rename must follow each other without a pause.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class MoveIfAbsentError extends Schema.TaggedError<MoveIfAbsentError>()(
  "MoveIfAbsentError",
  { source: Schema.String, target: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not move ${this.source} to ${this.target}.`;
  }
}

const codeOf = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

/** Makes `target` the same entry as `source`, failing with EEXIST when anything is there. */
const place = async (source: string, target: string, isWindows: boolean) => {
  const info = await NodeFSP.lstat(source);
  if (info.isFile()) {
    try {
      return await NodeFSP.link(source, target);
    } catch (cause) {
      if (codeOf(cause) === "EEXIST") throw cause;
      // Some file systems have no hard links, and each reports that with another code.
    }
  } else if (info.isSymbolicLink() && !isWindows) {
    // Windows does not say whether a link is a junction, so there it moves as it is, below.
    return await NodeFSP.symlink(await NodeFSP.readlink(source), target);
  }
  // No rename refuses a taken name, so only another program can still get between these two. A copy
  // could refuse, but one that is killed leaves half a file that the next undo takes for a new one.
  if (NodeFS.lstatSync(target, { throwIfNoEntry: false }) !== undefined)
    throw Object.assign(new Error(`EEXIST: ${target}`), { code: "EEXIST" });
  NodeFS.renameSync(source, target);
};

/** Whether an earlier move that was stopped before its last step already put `source` there. */
const alreadyPlaced = async (source: string, target: string) => {
  const [from, to] = await Promise.all(
    [source, target].map((entry) => NodeFSP.lstat(entry, { bigint: true })),
  );
  if (from!.isSymbolicLink() && to!.isSymbolicLink())
    return (await NodeFSP.readlink(source)) === (await NodeFSP.readlink(target));
  // Some file systems number every file 0, which tells none from another.
  return from!.isFile() && from!.ino !== 0n && from!.ino === to!.ino && from!.dev === to!.dev;
};

/**
 * Moves anything but a folder to `target`, or returns false and leaves both when something is
 * there. Unlike a rename, it also keeps a file written there after the caller looked.
 */
export const moveIfAbsent = Effect.fn("moveIfAbsent")(function* (source: string, target: string) {
  const isWindows = yield* HostProcess.isWindows;
  return yield* Effect.tryPromise({
    try: async () => {
      try {
        await place(source, target, isWindows);
      } catch (cause) {
        if (codeOf(cause) !== "EEXIST") throw cause;
        if (!(await alreadyPlaced(source, target))) return false;
      }
      await NodeFSP.rm(source, { force: true });
      return true;
    },
    catch: (cause) => new MoveIfAbsentError({ source, target, cause }),
  }).pipe(Effect.uninterruptible);
});
