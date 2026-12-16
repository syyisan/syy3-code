#!/usr/bin/env node
// Key-level merge and review of GT translation catalogs for upstream syncs: a line merge conflicts
// on every key `gt generate` reordered. `merge` three-way merges per key into the working tree;
// `diff` lists added, removed and changed keys per locale, ignoring order.
// Procedure: docs/internals/14_i18n.md (`vp run i18n:merge`).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
export type Catalog = Readonly<Record<string, unknown>>;

const APPS = ["web", "desktop"] as const;
const WORKTREE = "worktree";
const COMMITTED = "HEAD";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const lookup = (catalog: Catalog, key: string) =>
  Object.hasOwn(catalog, key) ? ([catalog[key]] as const) : undefined;

export interface CatalogMerge {
  readonly merged: Record<string, unknown>;
  /** Keys both sides changed differently; the `ours` value was kept. */
  readonly conflicts: ReadonlyArray<string>;
}

/** Three-way merge per key. Keeps `ours` order, then appends the keys only `theirs` added. */
export function mergeCatalog(base: Catalog, ours: Catalog, theirs: Catalog): CatalogMerge {
  const merged: Record<string, unknown> = {};
  const conflicts: Array<string> = [];
  const keys = [
    ...Object.keys(ours),
    ...Object.keys(theirs).filter((key) => !Object.hasOwn(ours, key)),
  ];
  for (const key of keys) {
    const [b, o, t] = [lookup(base, key), lookup(ours, key), lookup(theirs, key)];
    let result = o;
    if (same(o, t)) result = o;
    else if (same(b, o)) result = t;
    else if (!same(b, t)) conflicts.push(key);
    if (result !== undefined) merged[key] = result[0];
  }
  return { merged, conflicts };
}

export interface LocaleMerge {
  readonly catalog: Record<string, unknown>;
  readonly conflicts: ReadonlyArray<string>;
  /** Keys en.json no longer has. */
  readonly dropped: ReadonlyArray<string>;
  /** Keys en.json gained that this locale has no value for; the English value fills them. */
  readonly untranslated: ReadonlyArray<string>;
}

/** Merges a locale, then makes its keys match the merged source catalog, as `gt generate` does. */
export function mergeLocale(
  source: Catalog,
  base: Catalog,
  ours: Catalog,
  theirs: Catalog,
): LocaleMerge {
  const { merged, conflicts } = mergeCatalog(base, ours, theirs);
  const catalog: Record<string, unknown> = {};
  const dropped: Array<string> = [];
  const untranslated: Array<string> = [];
  for (const [key, value] of Object.entries(merged)) {
    if (Object.hasOwn(source, key)) catalog[key] = value;
    else dropped.push(key);
  }
  for (const [key, value] of Object.entries(source)) {
    if (!Object.hasOwn(catalog, key)) {
      catalog[key] = value;
      untranslated.push(key);
    }
  }
  return { catalog, conflicts, dropped, untranslated };
}

/**
 * True when the two source catalogs share too few keys to be the same GT key scheme. A GT major
 * upgrade (v12) re-hashes the keys and reshapes the values, so a per-key merge would add every
 * string as new and drop every translation.
 */
export function keySchemesDiffer(ours: Catalog, theirs: Catalog) {
  const theirKeys = Object.keys(theirs);
  const shared = theirKeys.filter((key) => Object.hasOwn(ours, key)).length;
  return theirKeys.length > 0 && shared < theirKeys.length / 2;
}

export interface CatalogDiff {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
}

/** What differs by key, so a moved line is not a change. */
export function diffCatalog(from: Catalog, to: Catalog): CatalogDiff {
  return {
    added: Object.keys(to).filter((key) => !Object.hasOwn(from, key)),
    removed: Object.keys(from).filter((key) => !Object.hasOwn(to, key)),
    changed: Object.keys(to).filter((key) => Object.hasOwn(from, key) && !same(from[key], to[key])),
  };
}

export class I18nCatalogError extends Schema.TaggedError<I18nCatalogError>()("I18nCatalogError", {
  operation: Schema.String,
  target: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} ${this.target}.`;
  }
}

const GtConfig = Schema.Struct({
  defaultLocale: Schema.String,
  locales: Schema.Array(Schema.String),
  files: Schema.Struct({ gt: Schema.Struct({ output: Schema.String }) }),
});

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(GtConfig));
// Catalogs hold thousands of keys, so they are parsed unvalidated rather than through a Schema.
const parseJson = (text: string): Catalog => JSON.parse(text);
const formatCatalog = (catalog: Catalog) => `${JSON.stringify(catalog, null, 2)}\n`;
const quote = (value: unknown) => JSON.stringify(value);

const repoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const failWith = (operation: string, target: string) =>
  Effect.mapError((cause: unknown) => new I18nCatalogError({ operation, target, cause }));

const decodeCatalog = (text: string, target: string) =>
  Effect.try({
    try: () => parseJson(text),
    catch: (cause) => new I18nCatalogError({ operation: "decode", target, cause }),
  });

const git = Effect.fn("git")(function* (root: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd: root }));
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

const gitFailure = (operation: string, target: string, result: { readonly stderr: string }) =>
  new I18nCatalogError({ operation, target, cause: result.stderr.trim() || "git failed" });

/** `git show` exits non-zero for a bad ref and for a missing file alike, so refs are checked first. */
const verifyRef = Effect.fn("verifyRef")(function* (root: string, ref: string) {
  if (ref === WORKTREE) return;
  const result = yield* git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]).pipe(
    failWith("run", "git"),
  );
  if (result.exitCode !== 0) {
    return yield* new I18nCatalogError({
      operation: "resolve",
      target: `ref ${ref}`,
      cause: "not a commit or tree in this repository",
    });
  }
});

interface AppCatalogs {
  readonly app: string;
  readonly defaultLocale: string;
  readonly locales: ReadonlyArray<string>;
  /** Repo-relative, forward-slash path of a locale's catalog, as git names it. */
  readonly catalogPath: (locale: string) => string;
}

/** A file at a verified git ref, or in the working tree for `worktree`. Undefined when that side lacks it. */
const readFile = Effect.fn("readFile")(function* (root: string, ref: string, repoPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (ref === WORKTREE) {
    return yield* fs.readFileString(path.join(root, repoPath)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      failWith("read", repoPath),
    );
  }
  const target = `${ref}:${repoPath}`;
  const shown = yield* git(root, ["show", target]).pipe(failWith("run", "git"));
  if (shown.exitCode === 0) return shown.stdout;
  const listed = yield* git(root, ["ls-tree", "--name-only", ref, "--", repoPath]).pipe(
    failWith("run", "git"),
  );
  if (listed.exitCode !== 0) return yield* gitFailure("read", target, listed);
  if (listed.stdout.trim() !== "") return yield* gitFailure("read", target, shown);
  return undefined;
});

/** An app's GT config as `ref` has it. Undefined when that side has no config for the app. */
const readAppCatalogsAt = Effect.fn("readAppCatalogsAt")(function* (
  root: string,
  ref: string,
  app: string,
) {
  const configPath = `apps/${app}/gt.config.json`;
  const text = yield* readFile(root, ref, configPath);
  if (text === undefined) return undefined;
  const config = yield* decodeConfig(text).pipe(failWith("read", `${ref}:${configPath}`));
  const output = config.files.gt.output;
  return {
    app,
    defaultLocale: config.defaultLocale,
    locales: config.locales,
    catalogPath: (locale) => `apps/${app}/${output.replace("[locale]", locale)}`,
  } satisfies AppCatalogs;
});

/** The merge writes into the working tree, so a file missing there fails it; only `diff` reads that as absent. */
const missingInWorktree = (repoPath: string) =>
  new I18nCatalogError({ operation: "read", target: repoPath, cause: "not in the working tree" });

/** The working tree's GT config, which the merge writes by. */
const readAppCatalogs = Effect.fn("readAppCatalogs")(function* (root: string, app: string) {
  const catalogs = yield* readAppCatalogsAt(root, WORKTREE, app);
  return catalogs ?? (yield* missingInWorktree(`apps/${app}/gt.config.json`));
});

/** A catalog at a verified git ref, or in the working tree for `worktree`. Empty when that side lacks it. */
const readCatalog = Effect.fn("readCatalog")(function* (
  root: string,
  ref: string,
  repoPath: string,
) {
  const text = yield* readFile(root, ref, repoPath);
  return text === undefined ? {} : yield* decodeCatalog(text, `${ref}:${repoPath}`);
});

interface Write {
  readonly repoPath: string;
  readonly catalog: Catalog;
}

interface MergeRefs {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

/** Computes an app's merged catalogs without writing, so a failure in any app leaves every file alone. */
const planMerge = Effect.fn("planMerge")(function* (root: string, app: string, refs: MergeRefs) {
  const { defaultLocale, locales, catalogPath } = yield* readAppCatalogs(root, app);
  const readAt = Effect.fn(function* (ref: string, locale: string) {
    const repoPath = catalogPath(locale);
    const text = yield* readFile(root, ref, repoPath);
    if (text !== undefined) return yield* decodeCatalog(text, `${ref}:${repoPath}`);
    return ref === WORKTREE ? yield* missingInWorktree(repoPath) : {};
  });
  // Each git read is a process spawn, which is slow on Windows, so read every catalog at once.
  const entries = yield* Effect.forEach(
    [defaultLocale, ...locales],
    (locale) =>
      Effect.all(
        {
          base: readAt(refs.base, locale),
          ours: readAt(refs.ours, locale),
          theirs: readAt(refs.theirs, locale),
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.map((catalogs) => [locale, catalogs] as const)),
    { concurrency: 10 },
  );
  const catalogs = new Map(entries);
  const sourceCatalogs = catalogs.get(defaultLocale)!;
  if (keySchemesDiffer(sourceCatalogs.ours, sourceCatalogs.theirs)) {
    return yield* new I18nCatalogError({
      operation: "merge",
      target: `${app} catalogs: --theirs shares fewer than half its keys with --ours, as after a GT major upgrade`,
      cause: "different GT key scheme",
    });
  }
  const source = mergeCatalog(sourceCatalogs.base, sourceCatalogs.ours, sourceCatalogs.theirs);
  const writes: Array<Write> = [{ repoPath: catalogPath(defaultLocale), catalog: source.merged }];
  const report = [
    `${app}/${defaultLocale}: ${Object.keys(source.merged).length} keys, ${source.conflicts.length} conflicts`,
    ...source.conflicts.map((key) => `  conflict ${key}: kept ours`),
  ];
  for (const locale of locales) {
    const { base, ours, theirs } = catalogs.get(locale)!;
    const result = mergeLocale(source.merged, base, ours, theirs);
    writes.push({ repoPath: catalogPath(locale), catalog: result.catalog });
    report.push(
      `${app}/${locale}: ${result.conflicts.length} conflicts, ${result.dropped.length} dropped, ${result.untranslated.length} untranslated`,
      ...result.conflicts.map(
        (key) => `  conflict ${key}: kept ours ${quote(result.catalog[key])}`,
      ),
    );
  }
  return { writes, report };
});

/** The given paths `git <args>` lists, NUL-separated so git does not quote them. */
const listPaths = Effect.fn("listPaths")(function* (
  root: string,
  args: ReadonlyArray<string>,
  repoPaths: ReadonlyArray<string>,
) {
  const listed = yield* git(root, [...args, "--", ...repoPaths]).pipe(failWith("run", "git"));
  if (listed.exitCode !== 0) return yield* gitFailure("list", repoPaths.join(", "), listed);
  return new Set(listed.stdout.split("\0").filter((repoPath) => repoPath !== ""));
});

/**
 * Stops before the merge would lose working-tree state: it reads `--ours` from git and replaces
 * the files. A catalog must match `HEAD` by key and exist on both sides or on neither (a new
 * output), and the index must not list it as unmerged, which outlasts a file restored by hand.
 */
const assertCatalogsCommitted = Effect.fn("assertCatalogsCommitted")(function* (
  root: string,
  writes: ReadonlyArray<Write>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoPaths = writes.map((write) => write.repoPath);
  const [unmerged, committedPaths] = yield* Effect.all(
    [
      listPaths(root, ["diff", "--name-only", "--diff-filter=U", "-z"], repoPaths),
      listPaths(root, ["ls-tree", "-r", "--name-only", "-z", COMMITTED], repoPaths),
    ],
    { concurrency: 2 },
  );
  if (unmerged.size > 0) {
    return yield* new I18nCatalogError({
      operation: "merge over unresolved Git conflicts in",
      target: `${[...unmerged].join(", ")}; finish or abort the Git merge first`,
      cause: "unmerged index entries",
    });
  }
  const edited = yield* Effect.forEach(
    repoPaths,
    Effect.fn(function* (repoPath) {
      const file = path.join(root, repoPath);
      const inWorktree = yield* fs.exists(file).pipe(failWith("read", repoPath));
      if (inWorktree !== committedPaths.has(repoPath)) return [repoPath];
      if (!inWorktree) return [];
      const text = yield* fs.readFileString(file).pipe(failWith("read", repoPath));
      const worktree = yield* Effect.try({
        try: () => parseJson(text),
        catch: (cause) =>
          new I18nCatalogError({
            operation: "parse",
            target: `${repoPath} (unresolved Git conflict markers or invalid JSON; restore it with git checkout first)`,
            cause,
          }),
      });
      const committed = yield* readCatalog(root, COMMITTED, repoPath);
      const diff = diffCatalog(committed, worktree);
      return diff.added.length + diff.removed.length + diff.changed.length > 0 ? [repoPath] : [];
    }),
    { concurrency: 10 },
  );
  const paths = edited.flat();
  if (paths.length > 0) {
    return yield* new I18nCatalogError({
      operation: "merge over uncommitted translation edits in",
      target: `${paths.join(", ")} (edited, deleted or untracked); commit or discard them first`,
      cause: "uncommitted catalog changes",
    });
  }
});

/**
 * Replaces the catalogs so a failed or interrupted write leaves them as they were. Everything is
 * first written beside its target, which is where a full disk fails; the renames that follow are
 * atomic per file, and a failed one puts back the files already replaced from the copies taken
 * beforehand. A catalog that cannot be put back keeps its copy, and the error says where it is.
 */
const replaceCatalogs = Effect.fn("replaceCatalogs")(function* (
  root: string,
  writes: ReadonlyArray<Write>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = writes.map(({ repoPath, catalog }) => {
    const file = path.join(root, repoPath);
    return {
      repoPath,
      file,
      text: formatCatalog(catalog),
      staged: `${file}.merge-new`,
      backup: `${file}.merge-old`,
    };
  });
  const replaced: Array<(typeof files)[number] & { readonly existed: boolean }> = [];
  const stuck: typeof replaced = [];

  const replaceAll = Effect.gen(function* () {
    const staged: typeof replaced = [];
    for (const entry of files) {
      const existed = yield* fs.exists(entry.file).pipe(failWith("read", entry.repoPath));
      yield* fs.writeFileString(entry.staged, entry.text).pipe(failWith("write", entry.repoPath));
      if (existed) {
        yield* fs.copyFile(entry.file, entry.backup).pipe(failWith("write", entry.repoPath));
      }
      staged.push({ ...entry, existed });
    }
    for (const entry of staged) {
      // An interrupt between a rename and its record would leave that catalog out of the restore.
      yield* fs
        .rename(entry.staged, entry.file)
        .pipe(
          failWith("write", entry.repoPath),
          Effect.andThen(Effect.sync(() => replaced.push(entry))),
          Effect.uninterruptible,
        );
    }
  });

  const restoreReplaced = Effect.gen(function* () {
    for (const entry of replaced.toReversed()) {
      const restore = entry.existed
        ? fs.rename(entry.backup, entry.file)
        : fs.remove(entry.file, { force: true });
      if (Result.isFailure(yield* Effect.result(restore))) stuck.push(entry);
    }
  });

  // A new catalog is not in `HEAD`, so `git checkout` cannot bring its absence back.
  const stuckAdvice = () =>
    stuck
      .map((entry) =>
        entry.existed
          ? `${entry.repoPath} (move ${entry.repoPath}.merge-old back over it, or restore it with git checkout)`
          : `${entry.repoPath} (new in this merge; delete it)`,
      )
      .join(", ");

  const removeLeftovers = Effect.suspend(() => {
    const kept = new Set(stuck.filter((entry) => entry.existed).map((entry) => entry.backup));
    return Effect.forEach(
      files.flatMap((entry) => [entry.staged, entry.backup]).filter((file) => !kept.has(file)),
      (leftover) => Effect.ignore(fs.remove(leftover, { force: true })),
      { discard: true },
    );
  });

  // `onError` also runs when the fiber is interrupted (Ctrl+C), which a typed catch never sees.
  yield* replaceAll.pipe(
    Effect.onError((cause) =>
      restoreReplaced.pipe(
        Effect.andThen(() =>
          stuck.length > 0 && !Cause.hasFails(cause)
            ? Console.error(`Could not restore ${stuckAdvice()}.`)
            : Effect.void,
        ),
      ),
    ),
    Effect.ensuring(removeLeftovers),
    Effect.mapError((failure) =>
      stuck.length === 0
        ? failure
        : new I18nCatalogError({
            operation: "restore",
            target: `${stuckAdvice()} after failing to ${failure.operation} ${failure.target}`,
            cause: failure,
          }),
    ),
  );
});

/**
 * Merges every app into the working tree, writing only after all of them were read and checked;
 * a failed write restores the catalogs already replaced.
 */
export const mergeCatalogs = Effect.fn("mergeCatalogs")(function* (
  root: string,
  apps: ReadonlyArray<string>,
  refs: MergeRefs,
) {
  yield* Effect.forEach(new Set([refs.base, refs.ours, refs.theirs, COMMITTED]), (ref) =>
    verifyRef(root, ref),
  );
  const plans = yield* Effect.forEach(apps, (app) => planMerge(root, app, refs));
  const writes = plans.flatMap((plan) => plan.writes);
  yield* assertCatalogsCommitted(root, writes);
  yield* replaceCatalogs(root, writes);
  return plans.flatMap((plan) => plan.report);
});

/**
 * Lists each app's added, removed and changed keys. Each side is read by its own GT config, so a
 * locale only one side has shows as added or removed and a moved output path still compares.
 * A side without a config is read by the other side's; an app neither configures gets one line saying so.
 */
export const diffCatalogs = Effect.fn("diffCatalogs")(function* (
  root: string,
  apps: ReadonlyArray<string>,
  refs: { readonly from: string; readonly to: string },
) {
  yield* Effect.forEach(new Set([refs.from, refs.to]), (ref) => verifyRef(root, ref));
  const lines: Array<string> = [];
  for (const app of apps) {
    const [fromConfig, toConfig] = yield* Effect.all(
      [readAppCatalogsAt(root, refs.from, app), readAppCatalogsAt(root, refs.to, app)],
      { concurrency: 2 },
    );
    const fromSide = fromConfig ?? toConfig;
    const toSide = toConfig ?? fromConfig;
    if (fromSide === undefined || toSide === undefined) {
      lines.push(`${app}: no GT config on either side`);
      continue;
    }
    const entries = yield* Effect.forEach(
      new Set([
        toSide.defaultLocale,
        ...toSide.locales,
        fromSide.defaultLocale,
        ...fromSide.locales,
      ]),
      (locale) =>
        Effect.all(
          [
            readCatalog(root, refs.from, fromSide.catalogPath(locale)),
            readCatalog(root, refs.to, toSide.catalogPath(locale)),
          ],
          { concurrency: 2 },
        ).pipe(Effect.map(([from, to]) => ({ locale, from, to }))),
      { concurrency: 10 },
    );
    for (const { locale, from, to } of entries) {
      const diff = diffCatalog(from, to);
      lines.push(
        `${app}/${locale}: +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}`,
        ...diff.added.map((key) => `  + ${key} ${quote(to[key])}`),
        ...diff.removed.map((key) => `  - ${key} ${quote(from[key])}`),
        ...diff.changed.map((key) => `  ~ ${key} ${quote(from[key])} -> ${quote(to[key])}`),
      );
    }
  }
  return lines;
});

const logLines = (lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (line) => Console.log(line), { discard: true });

const appFlag = Flag.String("app").pipe(
  Flag.withDescription(`Only this app (${APPS.join(", ")}); default all.`),
  Flag.optional,
);

const selectApps = Effect.fn("selectApps")(function* (app: Option.Option<string>) {
  if (Option.isNone(app)) return APPS.map((name) => name as string);
  if (!APPS.some((name) => name === app.value)) {
    return yield* new I18nCatalogError({
      operation: "find",
      target: `app ${app.value} (expected ${APPS.join(", ")})`,
      cause: "unknown app",
    });
  }
  return [app.value];
});

const mergeCommand = Command.make(
  "merge",
  {
    base: Flag.String("base").pipe(
      Flag.withDescription("Merge base of the sync, such as `git merge-base`."),
    ),
    ours: Flag.String("ours").pipe(Flag.withDescription("Fork side."), Flag.withDefault("HEAD")),
    theirs: Flag.String("theirs").pipe(
      Flag.withDescription("Upstream side, such as `upstream/main`."),
    ),
    app: appFlag,
  },
  Effect.fn(function* ({ base, ours, theirs, app }) {
    const root = yield* repoRoot;
    const apps = yield* selectApps(app);
    yield* logLines(yield* mergeCatalogs(root, apps, { base, ours, theirs }));
  }),
).pipe(
  Command.withDescription(
    "Three-way merge the catalogs per key into the working tree, only when they have no uncommitted edits; then run `vp run i18n:generate` and `vp run i18n:check`.",
  ),
);

const diffCommand = Command.make(
  "diff",
  {
    from: Flag.String("from").pipe(
      Flag.withDescription("Ref to compare from, such as `origin/syy3code`."),
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription("Ref to compare to; `worktree` is the working tree."),
      Flag.withDefault(WORKTREE),
    ),
    app: appFlag,
  },
  Effect.fn(function* ({ from, to, app }) {
    const root = yield* repoRoot;
    const apps = yield* selectApps(app);
    yield* logLines(yield* diffCatalogs(root, apps, { from, to }));
  }),
).pipe(
  Command.withDescription(
    "List added, removed and changed catalog keys, ignoring line order. Each side is read by its own GT config, so a locale only one side has shows as added or removed.",
  ),
);

export const i18nMergeCatalogsCommand = Command.make("i18n-merge-catalogs").pipe(
  Command.withDescription("Merge and review GT translation catalogs by key during upstream syncs."),
  Command.withSubcommands([mergeCommand, diffCommand]),
);

if (import.meta.main) {
  Command.run(i18nMergeCatalogsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
