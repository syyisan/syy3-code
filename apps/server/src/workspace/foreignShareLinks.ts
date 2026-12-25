// @effect-diagnostics nodeBuiltinImport:off - links must be read without following them.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isWithinRoot,
  type LinkText,
  NT_PATH_PATTERN,
  resolveShown,
  type ShareWalk,
  walkFromFolder,
  walkToForeignShare,
} from "@t3tools/shared/foreignShareLinks";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { canonicalPath } from "./canonicalPath.ts";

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

const resolveTrustedFolder = Effect.fnUntraced(function* (folder: string) {
  const path = yield* Path.Path;
  const written = resolveShown(path, folder);
  const resolved = yield* Effect.result(canonicalPath(written));
  if (resolved._tag === "Success") {
    return { written, real: resolveShown(path, resolved.success), unreadable: undefined };
  }
  const cause = resolved.failure;
  // A folder that is gone holds no files; any other failure says nothing about them.
  return { written, real: null, unreadable: cause.reason._tag === "NotFound" ? undefined : cause };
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
    const leads =
      walk !== true
        ? readsOntoForeignShare(walk)
        : folder.unreadable === undefined
          ? Effect.succeed(true)
          : Effect.fail(new UnreadableLinkError({ cause: folder.unreadable }));
    return leads.pipe(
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
export const agentPathLeadsToForeignShare = (input: {
  readonly target: string;
  readonly folders: ReadonlyArray<string>;
}) => Effect.map(agentPathReach(input), (reach) => reach !== "reached");

/** `agentPathLeadsToForeignShare`, telling apart a refusal where one of `folders` could not be resolved. */
export const agentPathReach = Effect.fnUntraced(function* (input: {
  readonly target: string;
  readonly folders: ReadonlyArray<string>;
}) {
  if ((yield* HostProcess.Platform) !== "win32") return "reached";
  const path = yield* Path.Path;
  let unresolved = false;
  for (const folder of input.folders) {
    const trusted = yield* resolveTrustedFolder(folder);
    const walk = walkFromFolder(path, trusted, input.target, "refuse");
    if (walk !== true && !(yield* leadsToForeignShare(walk))) return "reached";
    unresolved ||= trusted.real === null;
  }
  return unresolved ? "unresolved" : "leads";
});

/** The share a path names or first leads onto, or null for a local one. Opens nothing on the share. */
const firstShareOf = Effect.fnUntraced(function* (target: string) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const written = resolveShown(path, target);
  const from = path.parse(written).root;
  if (isNetworkPath(written)) return from;
  const link = yield* Effect.tryPromise({
    try: () => findForeignShareLink({ path, platform, from, target: written, trustedRoots: [] }),
    catch: (cause) => new UnreadableLinkError({ cause }),
  });
  return link === null ? null : path.parse(resolveShown(path, link)).root;
});

/**
 * Those of `folders` that can tell whether `target` may be reached: the local ones, and those on the
 * share it is on. Resolving another one would open a share that has nothing to do with it.
 */
export const foldersSharingWith = Effect.fnUntraced(function* (
  target: string,
  folders: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const shareOf = (value: string) =>
    firstShareOf(value).pipe(Effect.orElseSucceed(() => undefined));
  const share = yield* shareOf(target);
  return yield* Effect.filter(folders, (folder) =>
    Effect.map(
      shareOf(folder),
      (own) =>
        own === null ||
        (own !== undefined && typeof share === "string" && path.relative(own, share) === ""),
    ),
  );
});
