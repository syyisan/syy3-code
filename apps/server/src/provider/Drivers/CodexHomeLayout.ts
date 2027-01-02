// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's filesystem lacks junction creation and unlink.
import * as NodeFSP from "node:fs/promises";
import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

// Created in the shared home first, so a shadow's Codex cannot make its own copy.
const KNOWN_SHARED_DIRECTORIES = [
  ".tmp",
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;
const KNOWN_SHARED_DIRECTORY_NAMES: ReadonlySet<string> = new Set(KNOWN_SHARED_DIRECTORIES);

// A thread resumes after an account switch only from the shared home, so these may not split.
const THREAD_HISTORY_DIRECTORY_NAMES = new Set(["sessions", "archived_sessions"]);
// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set([
  "auth.json",
  "auth.lock",
  "auth.json.lock",
  "cloud-config-bundle-cache.json",
  "models_cache.json",
]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

// Codex renames a damaged database into the folder beside it, which a link to another volume breaks.
const DATABASE_BACKUP_DIRECTORY = "db-backups";
// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set([
  DATABASE_BACKUP_DIRECTORY,
  "log",
  "memories",
  "tmp",
  ".DS_Store",
]);
// Codex's Windows sandbox setup refuses to write through a link, so each home keeps its own.
const WINDOWS_SANDBOX_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".sandbox",
  ".sandbox-bin",
  ".sandbox-secrets",
]);
const WINDOWS_SHADOW_LOCAL_ENTRY_NAMES = new Set(
  [...SHADOW_LOCAL_ENTRY_NAMES, ...WINDOWS_SANDBOX_DIRECTORY_NAMES].map((name) =>
    name.toLowerCase(),
  ),
);
const SQLITE_ENTRY_NAME = /\.sqlite(?:-(?:shm|wal|journal))?$/iu;
const SQLITE_SIDECAR_SUFFIX = /-(?:shm|wal|journal)$/iu;
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "realPath",
      "remove",
      "stat",
      "symlink",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    windowsSymlinkPermissionDenied: Schema.optional(Schema.Boolean),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    const hint = this.windowsSymlinkPermissionDenied
      ? " Enable Windows Developer Mode to create symbolic links, then retry."
      : "";
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.${hint}`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' and shared home path '${this.sharedHomePath}' must be separate directories, with neither inside the other.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomeSessionsConflictError extends Schema.TaggedError<CodexShadowHomeSessionsConflictError>()(
  "CodexShadowHomeSessionsConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home folder '${this.linkPath}' holds its own thread history, so other accounts could not resume those threads. Stop Codex, then move the files in '${this.linkPath}' into the same subfolders of '${this.targetPath}'. Do not overwrite a file: where one with the same name is already there, move the shadow copy to a backup place under another name. Check that no files are left in '${this.linkPath}' before you delete it, then restart the server.`;
  }
}

export class CodexShadowHomeSharedReferenceError extends Schema.TaggedError<CodexShadowHomeSharedReferenceError>()(
  "CodexShadowHomeSharedReferenceError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    referencePath: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home entry '${this.linkPath}' was left as it is: the shared entry '${this.referencePath}' points to it or into it, so replacing it would delete shared files. Stop Codex, move the files that '${this.referencePath}' needs out of the shadow home so that it no longer points there, then restart the server.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomeSessionsConflictError,
  CodexShadowHomeSharedReferenceError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

/** A directory entry's device and inode, or `fallback` where the filesystem gives none. */
const entryIdentity = (info: FileSystem.File.Info, fallback: string) =>
  Option.match(info.ino, {
    onNone: () => fallback,
    onSome: (inode) => `${info.dev}:${inode}`,
  });

/** Removes a shadow's link to an entry it may not share, never what the link points to. */
const removeShadowSymlink = Effect.fn("CodexHomeLayout.removeShadowSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const linkPath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath,
  });
  if (state._tag === "Symlink") {
    // Windows rm can follow a junction during error recovery. Unlink only the reparse point.
    yield* Effect.tryPromise({
      try: () => NodeFSP.unlink(linkPath),
      catch: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "remove",
          path: linkPath,
          entryName: input.entryName,
          cause,
        }),
    });
    const sharedPath = path.join(input.sharedHomePath, input.entryName);
    const formerTarget = path.resolve(input.effectiveHomePath, state.target);
    if (
      path.relative(path.toNamespacedPath(sharedPath), path.toNamespacedPath(formerTarget)) !== ""
    ) {
      yield* Effect.logWarning(
        "Codex shadow home may not link this entry, so its link was removed. What it pointed to is unchanged.",
        { entryName: input.entryName, path: linkPath, formerTarget },
      );
    }
  }
});

const reportedShadowLocalEntries = new Set<string>();
const reportedUnsharedEntries = new Set<string>();

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly windows: boolean;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const entryError = (
    operation: "stat" | "remove" | "symlink",
    cause: unknown,
    windowsSymlinkPermissionDenied = false,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: operation === "stat" ? target : link,
      ...(operation === "symlink" ? { targetPath: target } : {}),
      entryName: input.entryName,
      ...(windowsSymlinkPermissionDenied ? { windowsSymlinkPermissionDenied } : {}),
      cause,
    });

  const createLink = Effect.gen(function* () {
    // Junctions can only point to local paths. Preserve symlinks for both forms of UNC path.
    if (input.windows && !/^\\\\(?:\?\\UNC\\|(?![?.]\\))/i.test(target)) {
      const info = yield* input.fileSystem.stat(target).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound" ? Effect.void : entryError("stat", cause),
        }),
      );
      if (info?.type === "Directory") {
        return yield* Effect.tryPromise({
          try: () => NodeFSP.symlink(path.resolve(target), link, "junction"),
          catch: (cause) => entryError("symlink", cause),
        });
      }
    }

    return yield* input.fileSystem
      .symlink(target, link)
      .pipe(
        Effect.mapError((cause) =>
          entryError("symlink", cause, input.windows && cause.reason._tag === "PermissionDenied"),
        ),
      );
  });

  const readLocalDirectory = input.fileSystem.readDirectory(link).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readDirectory",
          path: link,
          entryName: input.entryName,
          cause,
        }),
    }),
  );

  if (state._tag === "NotSymlink") {
    const entryKey = input.windows ? input.entryName.toLowerCase() : input.entryName;
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(entryKey)) {
      const info = yield* input.fileSystem.stat(link).pipe(
        Effect.mapError(
          (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "stat",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        ),
      );
      // A database another process made here since rejectShadowDatabases is kept like any file:
      // only this server's own setups are serialized, and that race is accepted.
      if (info.type !== "File" && info.type !== "Directory") {
        return yield* new CodexShadowHomeEntryConflictError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName: input.entryName,
          linkPath: link,
          targetPath: target,
        });
      }
      if (
        info.type === "Directory" &&
        THREAD_HISTORY_DIRECTORY_NAMES.has(entryKey) &&
        (yield* readLocalDirectory).length > 0
      ) {
        return yield* new CodexShadowHomeSessionsConflictError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName: input.entryName,
          linkPath: link,
          targetPath: target,
        });
      }
      // Codex can create this before the shared home has one, so the shadow keeps it. An
      // empty directory stays too: Codex may be about to write into it.
      if (reportedShadowLocalEntries.has(link)) return;
      reportedShadowLocalEntries.add(link);
      const kind = info.type === "Directory" ? "directory" : "file";
      return yield* Effect.logWarning(
        `Codex shadow home keeps its own ${kind}; this instance does not use the shared one.`,
        { entryName: input.entryName, path: link, sharedPath: target },
      );
    }

    if (entryKey === "thread-writer-locks") {
      const lockNames = yield* readLocalDirectory;
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (
        lockNames.some((name) => {
          const lockKey = input.windows ? name.toLowerCase() : name;
          return lockKey.endsWith(".lock") && lockKey !== ".coordination.lock";
        })
      ) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem
      .remove(link, { recursive: true })
      .pipe(Effect.mapError((cause) => entryError("remove", cause)));
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  const resolvedTargetMatches = input.windows
    ? path.toNamespacedPath(resolvedExisting) === path.toNamespacedPath(path.resolve(target))
    : resolvedExisting === target;
  if (!resolvedTargetMatches) {
    // Windows rm can follow a junction during error recovery. Unlink only the reparse point.
    yield* input.windows
      ? Effect.tryPromise({
          try: () => NodeFSP.unlink(link),
          catch: (cause) => entryError("remove", cause),
        })
      : input.fileSystem.remove(link).pipe(Effect.mapError((cause) => entryError("remove", cause)));
    yield* createLink;
  }
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

/**
 * Where the operating system takes a path, or none where nothing is there. Effect's `realPath`
 * is Node's own on POSIX, which applies a `..` in a link target before the link ahead of it.
 */
const readRealPath = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.realpath(target),
    catch: (cause) =>
      PlatformError.systemError({
        _tag:
          typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT"
            ? "NotFound"
            : "Unknown",
        module: "FileSystem",
        method: "realPath",
        pathOrDescriptor: target,
        cause,
      }),
  }).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );

/** The directory a path leads to, following links even where their targets do not exist yet. */
const resolveRealPath = Effect.fn("CodexHomeLayout.resolveRealPath")(function* (
  fileSystem: FileSystem.FileSystem,
  directory: string,
): Effect.fn.Return<string, PlatformError.PlatformError, Path.Path> {
  const path = yield* Path.Path;
  const existing = yield* readRealPath(directory);
  if (Option.isSome(existing)) return existing.value;
  const parent = path.dirname(directory);
  if (parent === directory) return directory;
  const realParent = yield* resolveRealPath(fileSystem, parent);
  const linkTarget = yield* fileSystem.readLink(directory).pipe(Effect.option);
  return Option.isSome(linkTarget)
    ? yield* resolveRealPath(fileSystem, path.resolve(realParent, linkTarget.value))
    : path.join(realParent, path.basename(directory));
});

/** What names a directory: Windows ignores case; elsewhere an existing one is its inode. */
const readDirectoryKey = Effect.fn("CodexHomeLayout.readDirectoryKey")(function* (
  fileSystem: FileSystem.FileSystem,
  directory: string,
  windows: boolean,
) {
  if (windows) return directory.toLowerCase();
  return yield* fileSystem.stat(directory).pipe(
    Effect.map((info) => entryIdentity(info, directory)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(directory),
    ),
  );
});

/** A home's own key, and the keys of it and every directory above it. */
const readHomeKeys = Effect.fn("CodexHomeLayout.readHomeKeys")(function* (
  fileSystem: FileSystem.FileSystem,
  homePath: string,
  windows: boolean,
) {
  const path = yield* Path.Path;
  let directory = yield* resolveRealPath(fileSystem, homePath);
  const own = yield* readDirectoryKey(fileSystem, directory, windows);
  const chain = new Set([own]);
  while (path.dirname(directory) !== directory) {
    directory = path.dirname(directory);
    chain.add(yield* readDirectoryKey(fileSystem, directory, windows));
  }
  return { own, chain };
});

/**
 * Fails unless neither home is, or is inside, the other. Through an alias or a nested home,
 * replacing the shadow's entries with links would delete shared ones.
 */
const rejectOverlappingHomes = Effect.fn("CodexHomeLayout.rejectOverlappingHomes")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly windows: boolean;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const keysOf = (homePath: string) =>
      readHomeKeys(input.fileSystem, homePath, input.windows).pipe(
        Effect.mapError(
          (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "realPath",
              path: homePath,
              cause,
            }),
        ),
      );
    const [shared, shadow] = yield* Effect.all([
      keysOf(input.sharedHomePath),
      keysOf(input.effectiveHomePath),
    ]);
    if (shared.chain.has(shadow.own) || shadow.chain.has(shared.own)) {
      return yield* new CodexShadowHomePathConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
      });
    }
  },
);

/**
 * POSIX shadows link SQLite files, and SQLite pairs a database with the -wal, -shm and -journal
 * beside it, so a shadow's own database among links to the shared ones would corrupt both.
 */
const rejectShadowDatabases = Effect.fn("CodexHomeLayout.rejectShadowDatabases")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly sharedEntryNames: ReadonlyArray<string>;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  for (const sharedName of input.sharedEntryNames) {
    if (!SQLITE_ENTRY_NAME.test(sharedName)) continue;
    // Any one shared file brings its whole database into question.
    const database = sharedName.replace(SQLITE_SIDECAR_SUFFIX, "");
    for (const entryName of new Set([database, sharedName])) {
      const linkPath = path.join(input.effectiveHomePath, entryName);
      const state = yield* readLinkState({ ...input, entryName, linkPath });
      if (state._tag !== "NotSymlink") continue;
      if (entryName !== database) {
        const info = yield* input.fileSystem.stat(linkPath).pipe(
          Effect.mapError(
            (cause) =>
              new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "stat",
                path: linkPath,
                entryName,
                cause,
              }),
          ),
        );
        // SQLite follows the database link to the shared sidecars, leaving this file unused.
        if (info.type === "File") continue;
      }
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        linkPath,
        targetPath: path.join(input.sharedHomePath, entryName),
      });
    }
  }
});

/**
 * The runtime locks are all that setup deletes with their contents. Fails when a shared entry
 * resolves to one the shadow holds itself, or into it.
 */
const rejectSharedReferences = Effect.fn("CodexHomeLayout.rejectSharedReferences")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly sharedEntryNames: ReadonlyArray<string>;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const fileSystemError = (operation: "stat" | "realPath", failedPath: string) =>
      Effect.mapError(
        (cause: PlatformError.PlatformError) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation,
            path: failedPath,
            cause,
          }),
      );
    /** The shadow's own locks by identity. A link there is only ever unlinked. */
    const locks = new Map<string, string>();
    for (const entryName of REPLACEABLE_SHARED_RUNTIME_ENTRIES) {
      const linkPath = path.join(input.effectiveHomePath, entryName);
      const info = yield* input.fileSystem.lstat(linkPath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
        fileSystemError("stat", linkPath),
      );
      if (Option.isSome(info) && info.value.type !== "SymbolicLink") {
        locks.set(entryIdentity(info.value, linkPath), entryName);
      }
    }
    if (locks.size === 0) return;
    for (const sharedName of input.sharedEntryNames) {
      const referencePath = path.join(input.sharedHomePath, sharedName);
      const destination = yield* readRealPath(referencePath).pipe(
        fileSystemError("realPath", referencePath),
      );
      if (Option.isNone(destination)) continue;
      // The destination holds no links, so its parents are the directories it is inside.
      let directory = destination.value;
      while (true) {
        const info = yield* input.fileSystem
          .lstat(directory)
          .pipe(fileSystemError("stat", directory));
        const entryName = locks.get(entryIdentity(info, directory));
        if (entryName !== undefined) {
          return yield* new CodexShadowHomeSharedReferenceError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            entryName,
            linkPath: path.join(input.effectiveHomePath, entryName),
            referencePath,
          });
        }
        if (path.dirname(directory) === directory) break;
        directory = path.dirname(directory);
      }
    }
  },
);

const materializeShadowHome = Effect.fn("CodexHomeLayout.materialize")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";

  const checkHomes = rejectOverlappingHomes({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    windows,
  });
  yield* checkHomes;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all([makeDirectory(layout.sharedHomePath), makeDirectory(effectiveHomePath)], {
    concurrency: "unbounded",
  });
  // A volume that ignores case shows that two new spellings are one only once they exist.
  yield* checkHomes;
  yield* Effect.all(
    KNOWN_SHARED_DIRECTORIES.map((directory) =>
      makeDirectory(path.join(layout.sharedHomePath, directory)),
    ),
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );
  // Relinking an entry first could hide that a shared one reaches a lock by way of it.
  yield* rejectSharedReferences({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
    sharedEntryNames,
  });
  if (!windows) {
    yield* rejectShadowDatabases({
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      sharedEntryNames,
    });
  }
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  const windowsSharedNames = windows ? new Set(sharedEntryNames) : undefined;
  const shadowLocalNames = windows ? WINDOWS_SHADOW_LOCAL_ENTRY_NAMES : SHADOW_LOCAL_ENTRY_NAMES;
  for (const entryName of sharedEntryNames) {
    const entryKey = windows ? entryName.toLowerCase() : entryName;
    // Windows links no SQLite file (see codexHomeEnvironment); any already here stays as it is.
    if (
      !isPrivateEntryName(entryKey) &&
      !shadowLocalNames.has(entryKey) &&
      !(windows && SQLITE_ENTRY_NAME.test(entryName))
    ) {
      // Use the spelling on disk when a known directory was pre-created with different casing.
      if (windowsSharedNames && !windowsSharedNames.has(entryKey)) {
        entries.delete(entryKey);
      }
      entries.add(entryName);
    }
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) => {
      const entryKey = windows ? entryName.toLowerCase() : entryName;
      const shouldUnlink =
        entryKey !== "auth.json" &&
        (isPrivateEntryName(entryKey) ||
          entryKey === DATABASE_BACKUP_DIRECTORY ||
          (windows && WINDOWS_SANDBOX_DIRECTORY_NAMES.has(entryKey)));
      return shouldUnlink
        ? removeShadowSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          })
        : Effect.void;
    },
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) => {
      const entryKey = windows ? entryName.toLowerCase() : entryName;
      if (isPrivateEntryName(entryKey)) {
        return Effect.void;
      }
      const linked = ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
        windows,
      });
      // Without Developer Mode, Windows refuses to symlink a file, and Codex then creates its own
      // copy in the shadow home. Either way the entry stays local instead of disabling the provider.
      return windows && !KNOWN_SHARED_DIRECTORY_NAMES.has(entryKey)
        ? linked.pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "CodexShadowHomeEntryConflictError" ||
                (error._tag === "CodexShadowHomeFileSystemError" && error.operation === "symlink"),
              (error) => {
                const reportKey = `${effectiveHomePath}\0${entryKey}`;
                if (reportedUnsharedEntries.has(reportKey)) {
                  return Effect.logDebug("Codex shadow home entry is not shared.", {
                    entryName,
                    detail: error.message,
                  });
                }
                reportedUnsharedEntries.add(reportKey);
                return Effect.logWarning(
                  "Codex shadow home entry is not shared, so this instance keeps its own copy. Enable Windows Developer Mode to share it.",
                  { entryName, detail: error.message },
                );
              },
            ),
          )
        : linked;
    },
    { discard: true },
  );

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

const isSqliteHomeName = (name: string) => name.toUpperCase() === "CODEX_SQLITE_HOME";

/**
 * Windows SQLite derives `-wal`/`-shm` from the path it was given, so a database linked into a
 * shadow gets a second WAL; Codex opens the shared home's through `CODEX_SQLITE_HOME` instead.
 * `environment` then `inherited` values win, and config.toml's `sqlite_home` beats both in Codex.
 */
export const codexHomeEnvironment = Effect.fn("CodexHomeLayout.codexHomeEnvironment")(function* (
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = {},
) {
  if (layout.mode !== "authOverlay" || !(yield* HostProcess.isWindows)) return environment;
  // Windows reads names without regard to case, and a child gets the first in sort order.
  const [configured] = [environment, inherited].flatMap((source) =>
    Object.keys(source)
      .filter(isSqliteHomeName)
      .toSorted()
      .flatMap((name) => source[name]?.trim() || []),
  );
  const next: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(environment).filter(([name]) => !isSqliteHomeName(name)),
  );
  next.CODEX_SQLITE_HOME = configured ?? layout.sharedHomePath;
  return next;
});

const shadowHomeMaterializationLeases = new Map<
  string,
  { readonly semaphore: Semaphore.Semaphore; users: number }
>();

// Two setups of one shadow would both find a link missing and race to create it.
const withShadowHomeMaterializationLease = <A, E, R>(
  shadowHomePath: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lease = shadowHomeMaterializationLeases.get(shadowHomePath) ?? {
      semaphore: Semaphore.makeUnsafe(1),
      users: 0,
    };
    shadowHomeMaterializationLeases.set(shadowHomePath, lease);
    lease.users++;
    return lease.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) shadowHomeMaterializationLeases.delete(shadowHomePath);
        }),
      ),
    );
  });

const reportedShadowSqliteHomes = new Set<string>();

// Says once per server process which of a shadow's own SQLite files Codex has stopped reading.
const reportUnusedShadowSqlite = Effect.fn("CodexHomeLayout.reportUnusedShadowSqlite")(function* (
  layout: CodexHomeLayout,
  sqliteHome: string,
) {
  const shadowHomePath = layout.effectiveHomePath;
  if (!shadowHomePath || reportedShadowSqliteHomes.has(shadowHomePath)) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.resolve(sqliteHome).toLowerCase() === shadowHomePath.toLowerCase()) return;
  const unused = yield* Effect.filter(
    (yield* fileSystem.readDirectory(shadowHomePath)).filter((name) =>
      SQLITE_ENTRY_NAME.test(name),
    ),
    // A link's data lives in the shared home; only the shadow's own files are left behind.
    (entryName) =>
      readLinkState({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath: shadowHomePath,
        entryName,
        linkPath: path.join(shadowHomePath, entryName),
      }).pipe(Effect.map((state) => state._tag === "NotSymlink")),
  );
  if (unused.length === 0) return;
  reportedShadowSqliteHomes.add(shadowHomePath);
  yield* Effect.logWarning(
    "Codex no longer uses the SQLite files in its shadow home; they are left in place.",
    { path: shadowHomePath, entries: unused.toSorted(), sqliteHome },
  );
});

/** Prepares the shadow home and returns the environment Codex must launch with. */
export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
) {
  const windows = yield* HostProcess.isWindows;
  const shadowKey = layout.effectiveHomePath ?? "";
  yield* withShadowHomeMaterializationLease(
    windows ? shadowKey.toLowerCase() : shadowKey,
    materializeShadowHome(layout),
  );
  const launchEnvironment = yield* codexHomeEnvironment(layout, environment);
  if (windows && layout.mode === "authOverlay" && launchEnvironment.CODEX_SQLITE_HOME) {
    // Reporting is informational, so a failure to list the shadow must not stop Codex.
    yield* reportUnusedShadowSqlite(layout, launchEnvironment.CODEX_SQLITE_HOME).pipe(
      Effect.ignore({ log: true }),
    );
  }
  return launchEnvironment;
});

/** Edits of the shared config.toml. Watches its folder, because editors often replace the file. */
export const codexSharedConfigChanges = (layout: CodexHomeLayout) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return fileSystem.watch(layout.sharedHomePath).pipe(
        Stream.filter((event) => path.basename(event.path) === "config.toml"),
        Stream.as(undefined),
      );
    }),
  ).pipe(Stream.ignoreCause({ log: true }));

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
