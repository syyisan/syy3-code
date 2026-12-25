// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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

interface ShareWalk {
  readonly path: Path.Path;
  readonly from: string;
  readonly target: string;
  readonly trustedRoots: ReadonlyArray<string>;
  /** A folder whose own links are trusted, and where it really is. */
  readonly linkedRoot?: { readonly written: string; readonly real: string };
}

/** What a link says, null for anything else, undefined when nothing is there. */
type LinkText = string | null | undefined;
/** Entries one scan already read, by path. Keep it no longer than the scan: links change. */
export type LinkCache = Map<string, Promise<LinkText>>;

// Nothing is there to follow. Any other failure leaves the path unknown.
const undefinedWhenMissing = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
};

const readLinkText = async (candidate: string): Promise<LinkText> => {
  const info = await NodeFSP.lstat(candidate).catch(undefinedWhenMissing);
  return info?.isSymbolicLink() ? await NodeFSP.readlink(candidate) : info && null;
};

const readLinkTextSync = (candidate: string): LinkText => {
  const info = NodeFS.lstatSync(candidate, { throwIfNoEntry: false });
  return info?.isSymbolicLink() ? NodeFS.readlinkSync(candidate) : info && null;
};

/** Yields each path to read and takes what it is; returns the first link onto another share. */
function* walkToForeignShare(input: ShareWalk): Generator<string, string | null, LinkText> {
  const { path, trustedRoots, linkedRoot } = input;
  const segmentsBelow = (folder: string, child: string) =>
    path.relative(folder, child).split(path.sep).filter(Boolean);

  let current = input.from;
  const pending = segmentsBelow(input.from, input.target);
  let links = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    const candidate = path.join(current, segment);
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

/**
 * The first link from `from` to `target` onto a share outside `trustedRoots`, or null. Reads
 * only links: Windows sends NTLM credentials on first touch, so call this before realpath or
 * stat. `from` must be trusted or already resolved. Rejects when a link cannot be read.
 */
export async function findForeignShareLink(
  input: ShareWalk & { readonly platform: NodeJS.Platform; readonly cache?: LinkCache | undefined },
): Promise<string | null> {
  if (input.platform !== "win32") return null;
  const { cache } = input;
  const read = (candidate: string) => {
    if (cache === undefined) return readLinkText(candidate);
    const known = cache.get(candidate);
    if (known !== undefined) return known;
    const reading = readLinkText(candidate);
    cache.set(candidate, reading);
    return reading;
  };
  const walk = walkToForeignShare(input);
  let step = walk.next();
  while (!step.done) step = walk.next(await read(step.value));
  return step.value;
}

/** An entry on the way to a path could not be read, so where the path leads is unknown. */
export class UnreadableLinkError extends Schema.TaggedError<UnreadableLinkError>()(
  "UnreadableLinkError",
  { cause: Schema.Defect() },
) {}

type LinkWalkInput = Omit<ShareWalk, "path"> & { readonly cache?: LinkCache | undefined };

const readsOntoForeignShare = Effect.fnUntraced(function* (input: LinkWalkInput) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: async () => (await findForeignShareLink({ ...input, path, platform })) !== null,
    catch: (cause) => new UnreadableLinkError({ cause }),
  });
});

/** `findForeignShareLink` for Effect callers. A link that cannot be read counts as one. */
export const leadsToForeignShare = (input: LinkWalkInput) =>
  readsOntoForeignShare(input).pipe(Effect.orElseSucceed(() => true));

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
  readonly cache?: LinkCache | undefined;
}) {
  const path = yield* Path.Path;
  const relative = path.relative(input.workspaceRoot, input.target);
  return yield* leadsToForeignShare({
    from: input.canonicalRoot,
    target: path.join(input.canonicalRoot, relative),
    trustedRoots: [input.canonicalRoot],
    linkedRoot: { written: input.workspaceRoot, real: input.canonicalRoot },
    cache: input.cache,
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

/** A folder the user opened, whose own links are trusted. `real` is null if it cannot be resolved. */
interface TrustedFolder {
  readonly written: string;
  readonly real: string | null;
}

const resolveShown = (path: Path.Path, value: string) => withoutDevicePrefix(path.resolve(value));

/** The walk that tells whether `file` leaves the shares `folder` is on, or true if it does as named. */
function walkFromFolder(
  path: Path.Path,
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

const resolveTrustedFolder = Effect.fnUntraced(function* (folder: string) {
  const path = yield* Path.Path;
  const written = resolveShown(path, folder);
  const real = yield* canonicalPath(written).pipe(
    Effect.map((resolved) => resolveShown(path, resolved)),
    Effect.orElseSucceed(() => null),
  );
  return { written, real } satisfies TrustedFolder;
});

export type ProjectShareCheck = (file: string) => Effect.Effect<boolean>;
const noShareCheck: ProjectShareCheck = () => Effect.succeed(false);

/**
 * Whether a link sends a project's file, or an icon its settings name, onto a share neither is on.
 * Links are followed from where the project really is, as Windows does; it is resolved once per
 * check. `namedShares: "refuse"` also refuses paths naming another share, for ones a file wrote.
 */
export const makeProjectLinkCheck = Effect.fnUntraced(function* (
  projectRoot: string,
  options?: { readonly namedShares: "refuse" },
) {
  if ((yield* HostProcess.Platform) !== "win32") return noShareCheck;
  const path = yield* Path.Path;
  const folder = yield* resolveTrustedFolder(projectRoot);
  let warned = false;
  // One line per check, since a lookup asks about dozens of files. Names only, not whole paths.
  const warn = (file: string) =>
    Effect.suspend(() => {
      if (warned) return Effect.void;
      warned = true;
      return Effect.logWarning(
        folder.real === null
          ? "Skipped a project's files: its folder could not be resolved"
          : "Skipped a project's file: it may lead onto another share",
        { project: path.basename(folder.written), file: path.basename(file) },
      );
    });
  return (file: string): Effect.Effect<boolean, UnreadableLinkError> => {
    const walk = walkFromFolder(path, folder, file, options?.namedShares ?? "trust");
    return (walk === true ? Effect.succeed(true) : readsOntoForeignShare(walk)).pipe(
      Effect.provideService(Path.Path, path),
      Effect.tap((leads) => (leads ? warn(file) : Effect.void)),
      Effect.tapError(() => warn(file)),
    );
  };
});

/** `makeProjectLinkCheck` for callers to whom a path that cannot be checked is one to skip. */
export const makeProjectShareCheck = Effect.fnUntraced(function* (
  ...args: Parameters<typeof makeProjectLinkCheck>
) {
  const check = yield* makeProjectLinkCheck(...args);
  return (file: string) => check(file).pipe(Effect.orElseSucceed(() => true));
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

/**
 * Whether a step of `segments`, from `folder` down, is a link onto a share `folder` is not on. For
 * settings a folder brings along. Links in the home folder are the user's own, so they are trusted.
 */
export const settingsPathLeadsToForeignShare = Effect.fnUntraced(function* (
  folder: string,
  ...segments: ReadonlyArray<string>
) {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const path = yield* Path.Path;
  if (path.relative(yield* HostProcess.HomeDirectory, folder) === "") return false;
  let current = folder;
  for (const segment of segments) {
    if (yield* entryLeadsToForeignShare(current, segment)) return true;
    current = path.join(current, segment);
  }
  return false;
});

/**
 * Whether a path an agent sent names or leads onto a share none of `folders` is on. The folders
 * are the ones the session may use, and one that reaches the path without leaving is enough.
 */
export const agentPathLeadsToForeignShare = Effect.fnUntraced(function* (input: {
  readonly target: string;
  readonly folders: ReadonlyArray<string>;
}) {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const path = yield* Path.Path;
  for (const folder of input.folders) {
    const trusted = yield* resolveTrustedFolder(folder);
    const walk = walkFromFolder(path, trusted, input.target, "refuse");
    if (walk !== true && !(yield* leadsToForeignShare(walk))) return false;
  }
  return true;
});

/** `agentPathLeadsToForeignShare` for callers that cannot wait. */
export function agentPathLeadsToForeignShareSync(input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly target: string;
  readonly folders: ReadonlyArray<string>;
}): boolean {
  if (input.platform !== "win32") return false;
  const { path } = input;
  const leads = (folder: string) => {
    try {
      const written = resolveShown(path, folder);
      const real = resolveShown(path, NodeFS.realpathSync(written));
      const walk = walkFromFolder(path, { written, real }, input.target, "refuse");
      if (walk === true) return true;
      const steps = walkToForeignShare(walk);
      let step = steps.next();
      while (!step.done) step = steps.next(readLinkTextSync(step.value));
      return step.value !== null;
    } catch {
      return true;
    }
  };
  return input.folders.every(leads);
}
