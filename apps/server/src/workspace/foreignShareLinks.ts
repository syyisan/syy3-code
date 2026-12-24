// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { canonicalPath } from "./canonicalPath.ts";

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
  /** A folder whose own links are trusted, and where it really is. */
  readonly linkedRoot?: { readonly written: string; readonly real: string };
}): Promise<string | null> {
  const { path, platform, trustedRoots, linkedRoot } = input;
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

/** `findForeignShareLink` for Effect callers. A link that cannot be read counts as one. */
export const leadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly from: string;
  readonly target: string;
  readonly trustedRoots: ReadonlyArray<string>;
  readonly linkedRoot?: { readonly written: string; readonly real: string };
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
    linkedRoot: { written: input.workspaceRoot, real: input.canonicalRoot },
  });
});

// Left on, `\\?\UNC\` would parse as the root of a path on any share.
const UNC_DEVICE_PREFIX_PATTERN = /^\\\\[?.]\\UNC\\/i;
const withoutDevicePrefix = (absolutePath: string) =>
  absolutePath.replace(UNC_DEVICE_PREFIX_PATTERN, "\\\\").replace(LOCAL_DEVICE_PREFIX_PATTERN, "");

/** The root of the share a path is on. A local drive or another device path has none. */
const shareRootOf = (path: Path.Path, absolutePath: string): ReadonlyArray<string> =>
  isNetworkPath(absolutePath) && !/^\\\\[?.]\\/.test(absolutePath)
    ? [path.parse(absolutePath).root]
    : [];

export type ProjectShareCheck = (file: string) => Effect.Effect<boolean>;
const noShareCheck: ProjectShareCheck = () => Effect.succeed(false);

/**
 * Whether a link sends a project's file, or an icon its settings name, onto a share neither is on.
 * Links are followed from where the project really is, as Windows does; it is resolved once per
 * check. `namedShares: "refuse"` also refuses paths naming another share, for ones a file wrote.
 */
export const makeProjectShareCheck = Effect.fnUntraced(function* (
  projectRoot: string,
  options?: { readonly namedShares: "refuse" },
) {
  if ((yield* HostProcess.Platform) !== "win32") return noShareCheck;
  const path = yield* Path.Path;
  const resolve = (value: string) => withoutDevicePrefix(path.resolve(value));
  const workspaceRoot = resolve(projectRoot);
  const canonicalRoot = yield* canonicalPath(workspaceRoot).pipe(
    Effect.map(resolve),
    Effect.orElseSucceed(() => null),
  );
  const projectShares = [workspaceRoot, canonicalRoot ?? workspaceRoot].flatMap((root) =>
    shareRootOf(path, root),
  );
  const check = Effect.fnUntraced(
    function* (file: string) {
      if (NT_PATH_PATTERN.test(file)) return true;
      const target = resolve(file);
      if (!isWithinRoot(path, workspaceRoot, target)) {
        if (
          options?.namedShares === "refuse" &&
          isNetworkPath(target) &&
          !projectShares.some((share) => isWithinRoot(path, share, target))
        ) {
          return true;
        }
        return yield* leadsToForeignShare({
          from: path.parse(target).root,
          target,
          trustedRoots: [...shareRootOf(path, target), ...projectShares],
        });
      }
      if (canonicalRoot === null) return true;
      return yield* leadsToForeignShare({
        from: canonicalRoot,
        target: path.join(canonicalRoot, path.relative(workspaceRoot, target)),
        trustedRoots: projectShares,
      });
    },
    Effect.provideService(Path.Path, path),
  );
  let warned = false;
  // One line per check, since a lookup asks about dozens of files. Names only, not whole paths.
  return (file: string) =>
    check(file).pipe(
      Effect.tap((leads) => {
        if (!leads || warned) return Effect.void;
        warned = true;
        return Effect.logWarning(
          canonicalRoot === null
            ? "Skipped a project's files: its folder could not be resolved"
            : "Skipped a project's file: it may lead onto another share",
          { project: path.basename(workspaceRoot), file: path.basename(file) },
        );
      }),
    );
});

/** `makeProjectShareCheck` for a single file. */
export const projectFileLeadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly workspaceRoot: string;
  readonly target: string;
}) {
  const leadsToShare = yield* makeProjectShareCheck(input.workspaceRoot);
  return yield* leadsToShare(input.target);
});

/**
 * Whether `name`, directly in `folder`, is a link onto a share the folder is not on. Trusts the
 * folder, and resolves it only when the entry is a link.
 */
export const entryLeadsToForeignShare = Effect.fnUntraced(function* (folder: string, name: string) {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const path = yield* Path.Path;
  const target = path.join(folder, name);
  const isLink = yield* Effect.promise(() =>
    NodeFSP.lstat(target).then(
      (info) => info.isSymbolicLink(),
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
    ),
  );
  return isLink && (yield* projectFileLeadsToForeignShare({ workspaceRoot: folder, target }));
});
