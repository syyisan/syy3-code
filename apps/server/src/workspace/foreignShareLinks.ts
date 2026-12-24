// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const isWithinRoot = (path: Path.Path, root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** Windows follows at most this many links in one path. */
const MAX_LINKS = 63;
// An NT namespace path can reach a share without a leading `\\`.
const NT_PATH_PATTERN = /^[\\/]\?\?[\\/]/;
// `\\?\C:\` names a local drive.
const LOCAL_DEVICE_PREFIX_PATTERN = /^[\\/]{2}\?[\\/](?=[A-Za-z]:)/;

/**
 * The first link from `from` to `target` onto a share outside `trustedRoots`, or null. Reads
 * only links: Windows sends NTLM credentials on first touch, so call this before realpath or
 * stat. `from` must be trusted or already resolved. Rejects when a link cannot be read.
 */
export async function findForeignShareLink(input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly from: string;
  readonly target: string;
  readonly trustedRoots: ReadonlyArray<string>;
}): Promise<string | null> {
  const { path, platform, trustedRoots } = input;
  if (platform !== "win32") return null;
  const segmentsBelow = (folder: string, child: string) =>
    path.relative(folder, child).split(path.sep).filter(Boolean);

  let current = input.from;
  const pending = segmentsBelow(input.from, input.target);
  let links = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    const candidate = path.join(current, segment);
    const info = await NodeFSP.lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      // Nothing is there to follow. Any other failure leaves the path unknown.
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (info === null) return null;
    if (!info.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    const written = await NodeFSP.readlink(candidate);
    const linkTarget = written.replace(LOCAL_DEVICE_PREFIX_PATTERN, "");
    // Resolved lexically, this would look like a folder of whichever root it was written in.
    if (NT_PATH_PATTERN.test(linkTarget)) return written;
    const destination = path.resolve(current, linkTarget);
    const trustedRoot = trustedRoots.find((root) => isWithinRoot(path, root, destination));
    // A relative link from a folder on a share stays on that share, so the destination counts too.
    const leavesDisk =
      isNetworkPath(linkTarget) ||
      isNetworkPath(destination.replace(LOCAL_DEVICE_PREFIX_PATTERN, ""));
    if (leavesDisk && (trustedRoot === undefined || !isNetworkPath(trustedRoot))) return written;
    links += 1;
    if (links > MAX_LINKS) return written;
    // Walk the destination too: it can pass through further links.
    current = trustedRoot ?? path.parse(destination).root;
    pending.unshift(...segmentsBelow(current, destination));
  }
  return null;
}

/** `findForeignShareLink` for Effect callers. A link that cannot be read counts as one. */
export const leadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly from: string;
  readonly target: string;
  readonly trustedRoots: ReadonlyArray<string>;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  return yield* Effect.promise(() =>
    findForeignShareLink({ ...input, path, platform }).then(
      (link) => link !== null,
      () => true,
    ),
  );
});

/** Absolute host paths can have links anywhere below the drive root. */
export const absolutePathLeadsToForeignShare = Effect.fnUntraced(function* (
  target: string,
  workspaceRoot?: string,
) {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  if (NT_PATH_PATTERN.test(target)) return true;

  const path = yield* Path.Path;
  const absoluteTarget = path.resolve(target);
  const trustedShare =
    workspaceRoot !== undefined && isNetworkPath(workspaceRoot)
      ? path.resolve(workspaceRoot)
      : undefined;
  if (isNetworkPath(absoluteTarget)) {
    if (trustedShare === undefined || !isWithinRoot(path, trustedShare, absoluteTarget)) {
      return true;
    }
    return yield* leadsToForeignShare({
      from: trustedShare,
      target: absoluteTarget,
      trustedRoots: [trustedShare],
    });
  }
  return yield* leadsToForeignShare({
    from: path.parse(absoluteTarget).root,
    target: absoluteTarget,
    trustedRoots: trustedShare === undefined ? [] : [trustedShare],
  });
});

/**
 * `absolutePathLeadsToForeignShare` for a path under a local `workspaceRoot` that may itself be, or
 * sit below, a link onto a share. Trusts the links down to the root and none below it. The walk
 * starts at `canonicalRoot`, since Windows resolves a relative link from where it really is.
 */
export const workspacePathLeadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly target: string;
  readonly workspaceRoot: string;
  readonly canonicalRoot: string;
}) {
  const path = yield* Path.Path;
  const relative = path.relative(input.workspaceRoot, input.target);
  return yield* leadsToForeignShare({
    from: input.canonicalRoot,
    target: path.join(input.canonicalRoot, relative),
    trustedRoots: [input.canonicalRoot],
  });
});

/**
 * Whether a link sends a registered project's file, or an icon its settings name elsewhere, onto a
 * share neither is on. Resolves the root only once a link has to be compared with it.
 */
export const projectFileLeadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly workspaceRoot: string;
  readonly target: string;
}) {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  if (NT_PATH_PATTERN.test(input.target)) return true;
  const path = yield* Path.Path;
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const target = path.resolve(input.target);
  if (!isWithinRoot(path, workspaceRoot, target)) {
    const { root } = path.parse(target);
    return yield* leadsToForeignShare({ from: root, target, trustedRoots: [root, workspaceRoot] });
  }
  const trustedRoots = [workspaceRoot];
  if (!(yield* leadsToForeignShare({ from: workspaceRoot, target, trustedRoots }))) return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const canonicalRoot = yield* fileSystem.realPath(workspaceRoot).pipe(Effect.option);
  return Option.isNone(canonicalRoot)
    ? true
    : yield* leadsToForeignShare({
        from: workspaceRoot,
        target,
        trustedRoots: [...trustedRoots, canonicalRoot.value],
      });
});
