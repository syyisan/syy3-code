// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";

const MAX_LINKS = 63;
const LOCAL_DEVICE_PREFIX_PATTERN = /^[\\/]{2}\?[\\/](?=[A-Za-z]:)/;

// Like FileSystem.realPath; the native one turns a mapped drive into its share.
const realPath = (value: string) =>
  new Promise<string | null>((resolve) =>
    NodeFS.realpath(value, (error, resolved) => resolve(error ? null : resolved)),
  );

/**
 * The real path of `target` when it and every link on the way to it stay inside `roots`, or null.
 * Unlike resolving first and comparing after, it never touches anything outside them, where a
 * lookup alone can mount a folder, sign in to a share or download a file. Open the returned path,
 * not `target`: only the former was checked.
 */
export async function realPathWithinRoots(input: {
  readonly path: Path.Path;
  readonly target: string;
  readonly roots: ReadonlyArray<string>;
}): Promise<string | null> {
  const { path } = input;
  const roots: Array<{ readonly real: string; readonly names: ReadonlyArray<string> }> = [];
  for (const root of input.roots) {
    const real = await realPath(root);
    if (real === null) continue;
    // A path may also spell a root as the native lookup does, with Windows short names expanded.
    const native = await NodeFSP.realpath(root).catch(() => real);
    roots.push({ real, names: [path.resolve(root), real, native] });
  }
  const segmentsOf = (value: string) =>
    value.split(path.sep === "\\" ? /[\\/]/ : "/").filter((part) => part !== "" && part !== ".");

  const target = path.resolve(input.target);
  let current = path.parse(target).root;
  const pending = segmentsOf(target.slice(current.length));
  // Names outside the roots are only compared, never looked up, so each may still be a link.
  let unchecked = false;
  let links = 0;
  while (true) {
    const root = roots.find(({ names }) =>
      names.some((name) => path.relative(name, current) === ""),
    );
    if (root !== undefined) {
      current = root.real;
      unchecked = false;
    }
    const inside = !unchecked && roots.some(({ real }) => isWithinRoot(path, current, real));
    const segment = pending.shift();
    if (segment === undefined) return inside ? current : null;
    if (segment === "..") {
      // The system follows a link before it goes up, so the parent of an unchecked name is unknown.
      if (unchecked) return null;
      current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, segment);
    if (!inside) {
      current = candidate;
      unchecked = true;
      continue;
    }
    const info = await NodeFSP.lstat(candidate).catch(() => null);
    if (info === null) return null;
    if (!info.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return null;
    const written = await NodeFSP.readlink(candidate).catch(() => null);
    if (written === null) return null;
    const destination = written.replace(LOCAL_DEVICE_PREFIX_PATTERN, "");
    const destinationRoot = path.parse(destination).root;
    if (path.isAbsolute(destination)) current = path.resolve(current, destinationRoot);
    // `C:name` depends on a drive's current folder.
    else if (destinationRoot !== "") return null;
    pending.unshift(...segmentsOf(destination.slice(destinationRoot.length)));
  }
}
