// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFSP from "node:fs/promises";

import type * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";

const MAX_LINKS = 63;
const LOCAL_DEVICE_PREFIX_PATTERN = /^[\\/]{2}\?[\\/](?=[A-Za-z]:)/;

/**
 * The real path of `target` when it and every link on the way to it stay inside `roots`, or null.
 * Unlike resolving first and comparing after, it never touches anything outside them, where a
 * lookup alone can mount a folder, sign in to a share or download a file.
 */
export async function realPathWithinRoots(input: {
  readonly path: Path.Path;
  readonly target: string;
  readonly roots: ReadonlyArray<string>;
}): Promise<string | null> {
  const { path } = input;
  const enter = async (target: string) => {
    for (const root of input.roots) {
      const real = await NodeFSP.realpath(root).catch(() => null);
      if (real === null) continue;
      const base = [path.resolve(root), real].find((base) => isWithinRoot(path, target, base));
      if (base === undefined) continue;
      const pending = path.relative(base, target).split(path.sep).filter(Boolean);
      return { current: real, pending };
    }
    return null;
  };

  let place = await enter(path.resolve(input.target));
  for (let links = 0; place !== null && links <= MAX_LINKS; links += 1) {
    let { current } = place;
    const { pending } = place;
    let linked: string | undefined;
    for (const [index, segment] of pending.entries()) {
      const candidate = path.join(current, segment);
      const info = await NodeFSP.lstat(candidate).catch(() => null);
      if (info === null) return null;
      if (info.isSymbolicLink()) {
        const written = await NodeFSP.readlink(candidate).catch(() => null);
        if (written === null) return null;
        const destination = written.replace(LOCAL_DEVICE_PREFIX_PATTERN, "");
        linked = path.join(path.resolve(current, destination), ...pending.slice(index + 1));
        break;
      }
      current = candidate;
    }
    if (linked === undefined) return current;
    place = await enter(linked);
  }
  return null;
}
