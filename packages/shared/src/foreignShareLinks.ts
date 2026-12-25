// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFS from "node:fs";
import type * as Path from "effect/Path";

import { isNetworkPath } from "./path.ts";

type PathOps = Pick<Path.Path, "isAbsolute" | "join" | "parse" | "relative" | "resolve" | "sep">;

export const isWithinRoot = (path: PathOps, root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** Windows follows at most this many links in one path. */
const MAX_LINKS = 63;
// An NT namespace path can reach a share without a leading `\\`.
export const NT_PATH_PATTERN = /^[\\/]\?\?[\\/]/;
// `\\?\C:\` names a local drive.
const LOCAL_DEVICE_PREFIX_PATTERN = /^[\\/]{2}\?[\\/](?=[A-Za-z]:)/;
// No Windows file has such a name, and `lstat` reads it as another entry than opening it does:
// `link:stream` is missing to one and follows `link` for the other.
const AMBIGUOUS_NAME_PATTERN = /:|[. ]$/;

export interface ShareWalk {
  readonly path: PathOps;
  readonly from: string;
  readonly target: string;
  readonly trustedRoots: ReadonlyArray<string>;
  /** A folder whose own links are trusted, and where it really is. */
  readonly linkedRoot?: { readonly written: string; readonly real: string };
}

/** What a link says, null for anything else, undefined when nothing is there. */
export type LinkText = string | null | undefined;
const readLinkTextSync = (candidate: string): LinkText => {
  const info = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
  return info?.isSymbolicLink() ? NodeFS.readlinkSync(candidate) : info && null;
};

/**
 * Yields each path to read and takes what it is; returns the first link onto another share, or the
 * first path whose name does not say which entry it opens.
 */
export function* walkToForeignShare(input: ShareWalk): Generator<string, string | null, LinkText> {
  const { path, trustedRoots, linkedRoot } = input;
  const segmentsBelow = (folder: string, child: string) =>
    path.relative(folder, child).split(path.sep).filter(Boolean);

  let current = input.from;
  const pending = segmentsBelow(input.from, input.target);
  let links = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    const candidate = path.join(current, segment);
    if (AMBIGUOUS_NAME_PATTERN.test(segment)) return candidate;
    const written = yield candidate;
    if (written === undefined) return null;
    if (written === null) {
      current = candidate;
      continue;
    }
    const linkTarget = written.replace(LOCAL_DEVICE_PREFIX_PATTERN, "");
    // Resolved lexically, this would look like a folder of whichever root it was written in.
    if (NT_PATH_PATTERN.test(linkTarget)) return written;
    const resolved = path.resolve(current, linkTarget);
    const destination =
      linkedRoot !== undefined && isWithinRoot(path, linkedRoot.written, resolved)
        ? path.join(linkedRoot.real, path.relative(linkedRoot.written, resolved))
        : resolved;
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

// Left on, `\\?\UNC\` would parse as the root of a path on any share.
const UNC_DEVICE_PREFIX_PATTERN = /^\\\\[?.]\\UNC\\/i;
const withoutDevicePrefix = (absolutePath: string) =>
  absolutePath.replace(UNC_DEVICE_PREFIX_PATTERN, "\\\\").replace(LOCAL_DEVICE_PREFIX_PATTERN, "");

/** The root of the share a path is on. A local drive or another device path has none. */
const shareRootOf = (path: PathOps, absolutePath: string): ReadonlyArray<string> =>
  isNetworkPath(absolutePath) && !/^\\\\[?.]\\/.test(absolutePath)
    ? [path.parse(absolutePath).root]
    : [];

/** A folder the user opened, whose own links are trusted. `real` is null if it cannot be resolved. */
export interface TrustedFolder {
  readonly written: string;
  readonly real: string | null;
}

export const resolveShown = (path: PathOps, value: string) =>
  withoutDevicePrefix(path.resolve(value));

/** The walk that tells whether `file` leaves the shares `folder` is on, or true if it does as named. */
export function walkFromFolder(
  path: PathOps,
  folder: TrustedFolder,
  file: string,
  namedShares: "trust" | "refuse",
): ShareWalk | true {
  if (NT_PATH_PATTERN.test(file)) return true;
  const target = resolveShown(path, file);
  const shares = [folder.written, folder.real ?? folder.written].flatMap((root) =>
    shareRootOf(path, root),
  );
  if (isWithinRoot(path, folder.written, target)) {
    if (folder.real === null) return true;
    return {
      path,
      from: folder.real,
      target: path.join(folder.real, path.relative(folder.written, target)),
      trustedRoots: shares,
    };
  }
  if (
    namedShares === "refuse" &&
    isNetworkPath(target) &&
    !shares.some((share) => isWithinRoot(path, share, target))
  ) {
    return true;
  }
  return {
    path,
    from: path.parse(target).root,
    target,
    trustedRoots: [...shareRootOf(path, target), ...shares],
  };
}

/**
 * Whether a path an agent sent names or leads onto a share none of `folders` is on. The folders
 * are the ones the session may use, and one that reaches the path without leaving is enough.
 */
export function pathLeavesTrustedFolders(input: {
  readonly path: PathOps;
  readonly platform: NodeJS.Platform;
  readonly target: string;
  readonly folders: ReadonlyArray<TrustedFolder>;
}): boolean {
  if (input.platform !== "win32") return false;
  return input.folders.every((folder) => {
    try {
      const walk = walkFromFolder(input.path, folder, input.target, "refuse");
      if (walk === true) return true;
      const steps = walkToForeignShare(walk);
      let step = steps.next();
      while (!step.done) step = steps.next(readLinkTextSync(step.value));
      return step.value !== null;
    } catch {
      return true;
    }
  });
}

/** `folder` as `pathLeavesTrustedFolders` takes it. It is opened, so only for one the user chose. */
function trustedFolderSync(path: PathOps, folder: string): TrustedFolder {
  const written = resolveShown(path, folder);
  try {
    return { written, real: resolveShown(path, NodeFS.realpathSync(written)) };
  } catch {
    return { written, real: null };
  }
}

/** `agentPathLeadsToForeignShare` for callers that cannot wait. */
export function agentPathLeadsToForeignShareSync(input: {
  readonly path: PathOps;
  readonly platform: NodeJS.Platform;
  readonly target: string;
  readonly folders: ReadonlyArray<string>;
}): boolean {
  if (input.platform !== "win32") return false;
  // One folder at a time: the first that reaches the path spares opening the others.
  return input.folders.every((folder) =>
    pathLeavesTrustedFolders({ ...input, folders: [trustedFolderSync(input.path, folder)] }),
  );
}
