#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Git paths use "/" on every OS, which only path.posix joins.

import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  migrationManifest,
  startupMigrationHistoryProblem,
  unknownMigrations,
  type MigrationRow,
} from "@t3tools/shared/databaseMigrationHistory";
import * as Cache from "effect/Cache";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  declaredTypes,
  listedMigrations,
  outlineModule,
  type Migration,
  type ModuleOutline,
} from "./lib/upstream-schema.ts";

const FIXTURES = "apps/server/src/persistence/testkit/upstreamDatabases";
const PERSISTENCE = "apps/server/src/persistence";
const TYPE_SOURCES = [
  {
    label: "イベント",
    path: "packages/contracts/src/orchestrationV2.ts",
    name: "OrchestrationV2DomainEvent",
  },
  {
    label: "turn item",
    path: "packages/contracts/src/orchestrationV2.ts",
    name: "OrchestrationV2TurnItem",
  },
  {
    label: "プロジェクトのイベント",
    path: `${PERSISTENCE}/OrchestrationEventStore.ts`,
    name: "ProjectEventType",
  },
] as const;

/** Failing to check exits with 1, so finding a change needs its own code. */
const EXIT_CODE_CHANGED = 2;

export class UpstreamDatabaseChangedError extends Schema.TaggedError<UpstreamDatabaseChangedError>()(
  "UpstreamDatabaseChangedError",
  { changes: Schema.Number },
) {
  override readonly [Runtime.errorExitCode] = EXIT_CODE_CHANGED;
  override readonly [Runtime.errorReported] = false;
  override get message() {
    return `上流の DB に、対応を確かめていない変化が ${this.changes} 件あります。`;
  }
}

export class UpstreamDatabaseCheckError extends Schema.TaggedError<UpstreamDatabaseCheckError>()(
  "UpstreamDatabaseCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message() {
    return `確かめられませんでした: ${this.detail}`;
  }
}

const git = Effect.fn("upstreamDatabase.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const read = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(Stream.decodeText(), Stream.mkString);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [read(child.stdout), read(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr: stderr.trim(), exitCode: Number(exitCode) };
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamDatabaseCheckError({ detail: `git ${args[0]} を実行できません`, cause }),
    ),
  );
});

const gitOutput = Effect.fn("upstreamDatabase.gitOutput")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* git(cwd, args);
  if (result.exitCode !== 0) {
    return yield* new UpstreamDatabaseCheckError({
      detail: `git ${args.join(" ")}: ${result.stderr}`,
    });
  }
  return result.stdout;
});

const parsed = <A>(what: string, parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (cause) =>
      new UpstreamDatabaseCheckError({
        detail: `${what} の書き方が変わり、読み取れません。scripts/lib/upstream-schema.ts を直してください（${cause instanceof Error ? cause.message : String(cause)}）`,
        cause,
      }),
  });

interface Baseline {
  readonly tag: string;
  readonly commit: string;
}

/**
 * The newest upstream build whose database the adoption tests cover. Its commit is in the header
 * scripts/syy3code-upstream-databases.sh writes, so there is no separate baseline to keep.
 */
const readBaseline = Effect.fn("upstreamDatabase.readBaseline")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, FIXTURES);
  const databases: Array<Baseline & { readonly head: number }> = [];
  for (const name of yield* fs.readDirectory(directory)) {
    if (!name.endsWith(".sql")) continue;
    const text = yield* fs.readFileString(path.join(directory, name));
    const header =
      /^-- The empty database upstream T3 Code (\S+) \(([0-9a-f]{7,40})\) creates\./.exec(text);
    const ids = [...text.matchAll(/^INSERT INTO "effect_sql_migrations" VALUES \((\d+),/gm)];
    if (header === null || ids.length === 0) {
      return yield* new UpstreamDatabaseCheckError({
        detail: `${FIXTURES}/${name} の見出しか台帳がありません`,
      });
    }
    const [, tag, commit] = header as unknown as [string, string, string];
    databases.push({ tag, commit, head: Math.max(...ids.map((match) => Number(match[1]))) });
  }
  // Older databases come from release tags, which fetching main without tags can leave out.
  const head = Math.max(...databases.map((database) => database.head));
  let newest: (Baseline & { readonly time: number }) | undefined;
  for (const { tag, commit } of databases.filter((database) => database.head === head)) {
    const found = yield* git(root, ["show", "-s", "--format=%ct", `${commit}^{commit}`]);
    if (found.exitCode !== 0) {
      return yield* new UpstreamDatabaseCheckError({
        detail: `${tag} のコミット ${commit} がありません。先に上流の main を git fetch --no-tags で取得してください`,
      });
    }
    const time = Number(found.stdout);
    if (newest === undefined || time > newest.time) newest = { tag, commit, time };
  }
  if (newest === undefined) {
    return yield* new UpstreamDatabaseCheckError({ detail: `${FIXTURES} に DB がありません` });
  }
  return newest satisfies Baseline;
});

/** The repository file behind an import, or undefined for a package this check does not follow. */
const importedFile = (file: string, specifier: string) =>
  specifier.startsWith(".")
    ? NodePath.posix.join(NodePath.posix.dirname(file), specifier)
    : /^@t3tools\/shared\//.test(specifier)
      ? `packages/shared/src/${specifier.slice("@t3tools/shared/".length)}.ts`
      : undefined;

/**
 * The code one migration runs at `commit`: its own file, everything that runs when a module it
 * loads does, and every declaration it reaches, in this repository's server and shared packages.
 * Following names keeps an unrelated function in a shared module from counting as a change.
 */
const makeMigrationCode = Effect.fn("upstreamDatabase.makeMigrationCode")(function* (
  root: string,
  commit: string,
) {
  const outlines = yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    lookup: (file: string) =>
      gitOutput(root, ["show", `${commit}:${file}`]).pipe(
        Effect.flatMap((source) => parsed(file, () => outlineModule(source))),
      ),
  });
  /** The module that exports `name` to `file`'s importers: `file`, or one behind its `export *`. */
  const exporter = Effect.fnUntraced(function* (file: string, name: string) {
    const seen = new Set([file]);
    for (const module of seen) {
      const { exports, stars } = yield* Cache.get(outlines, module);
      const source = exports.get(name);
      if (source !== undefined) return { module, source };
      for (const star of stars) {
        const target = importedFile(module, star);
        if (target !== undefined) seen.add(target);
      }
    }
    return undefined;
  });
  return Effect.fn("upstreamDatabase.migrationCode")(function* (migration: Migration) {
    const code = new Map<string, string>();
    const loaded = new Set<string>();
    const wanted = new Map<
      string,
      { readonly file: string; readonly name: string; readonly isExport: boolean }
    >();
    const load = (file: string, specifier: string) => {
      const target = importedFile(file, specifier);
      if (target !== undefined) loaded.add(target);
      return target;
    };
    const want = (file: string, name: string, isExport: boolean) =>
      wanted.set(`${file} ${name} ${isExport}`, { file, name, isExport });
    const follow = (file: string, source: { readonly from?: string; readonly name: string }) => {
      if (source.from === undefined) return want(file, source.name, false);
      const target = load(file, source.from);
      return target === undefined ? undefined : want(target, source.name, true);
    };
    const add = Effect.fnUntraced(function* (
      file: string,
      key: string,
      part: ModuleOutline["whole"],
    ) {
      const { declarations, imports } = yield* Cache.get(outlines, file);
      if (part.code !== "") code.set(key, part.code);
      for (const from of part.loads) follow(file, { from, name: "*" });
      for (const name of part.uses) {
        if (declarations.has(name) || imports.has(name)) want(file, name, false);
      }
    });
    const addWhole = Effect.fnUntraced(function* (file: string) {
      const { whole, stars, exports } = yield* Cache.get(outlines, file);
      yield* add(file, file, whole);
      for (const source of exports.values()) if (source.from !== undefined) follow(file, source);
      for (const from of stars) follow(file, { from, name: "*" });
    });

    const start = NodePath.posix.join(PERSISTENCE, migration.path);
    loaded.add(start);
    want(start, "*", true);
    let modules = 0;
    let names = 0;
    while (modules < loaded.size || names < wanted.size) {
      for (const file of [...loaded].slice(modules)) {
        modules += 1;
        const outline = yield* Cache.get(outlines, file);
        for (const specifier of outline.modules) load(file, specifier);
        yield* add(file, `${file} の読み込み時の処理`, outline.onLoad);
      }
      for (const { file, name, isExport } of [...wanted.values()].slice(names)) {
        names += 1;
        if (name === "*") {
          yield* addWhole(file);
          continue;
        }
        if (isExport) {
          const found = yield* exporter(file, name);
          // A name this cannot find stands for its whole module, and all that module passes on.
          if (found === undefined) yield* addWhole(file);
          else follow(found.module, found.source);
          continue;
        }
        const { declarations, imports } = yield* Cache.get(outlines, file);
        const declared = declarations.get(name);
        const imported = imports.get(name);
        if (declared !== undefined) yield* add(file, `${file} の ${name}`, declared);
        else if (imported !== undefined) follow(file, imported);
        else yield* addWhole(file);
      }
    }
    return code;
  });
});

/** Migrations in both commits whose own code, or code they call, differs. */
const changedMigrations = Effect.fn("upstreamDatabase.changedMigrations")(function* (input: {
  readonly root: string;
  readonly from: string;
  readonly to: string;
  readonly migrations: ReadonlyArray<Migration>;
  readonly pathAfter: (migration: Migration) => string;
}) {
  const codeBefore = yield* makeMigrationCode(input.root, input.from);
  const codeAfter = yield* makeMigrationCode(input.root, input.to);
  return yield* Effect.forEach(
    input.migrations,
    (migration) =>
      Effect.gen(function* () {
        const before = yield* codeBefore(migration);
        const after = yield* codeAfter({ ...migration, path: input.pathAfter(migration) });
        const parts = [...new Set([...before.keys(), ...after.keys()])].filter(
          (key) => before.get(key) !== after.get(key),
        );
        return { migration, parts };
      }),
    { concurrency: 8 },
  ).pipe(Effect.map((found) => found.filter(({ parts }) => parts.length > 0)));
});

const named = ({ id, name }: MigrationRow) => `${id}_${name}`;

export interface UpstreamDatabaseReport {
  readonly text: string;
  readonly changes: number;
}

/** Compares the database `ref` writes with the one this repository was last checked against. */
export const checkUpstreamDatabase = Effect.fn("upstreamDatabase.check")(function* (input: {
  readonly root: string;
  readonly ref: string;
}) {
  const { root } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const to = (yield* gitOutput(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${input.ref}^{commit}`,
  ])).trim();
  const baseline = yield* readBaseline(root);
  if ((yield* git(root, ["merge-base", "--is-ancestor", baseline.commit, to])).exitCode !== 0) {
    return yield* new UpstreamDatabaseCheckError({
      detail: `${input.ref} は、基準の ${baseline.tag}（${baseline.commit}）より後の上流ではありません。上流の main を取得し直してください`,
    });
  }
  const behind = (yield* gitOutput(root, [
    "rev-list",
    "--count",
    `${baseline.commit}..${to}`,
  ])).trim();

  const migrationsAt = (commit: string) =>
    gitOutput(root, ["show", `${commit}:${PERSISTENCE}/Migrations.ts`]).pipe(
      Effect.flatMap((source) => parsed("上流の Migrations.ts", () => listedMigrations(source))),
    );
  const before = yield* migrationsAt(baseline.commit);
  const after = yield* migrationsAt(to);
  const beforeIds = new Set(before.map(({ id }) => id));
  const afterById = new Map(after.map((migration) => [migration.id, migration]));

  const unregistered = new Set(unknownMigrations(after, migrationManifest));
  const moved = before.filter((migration) => afterById.get(migration.id)?.name !== migration.name);
  const edited = yield* changedMigrations({
    root,
    from: baseline.commit,
    to,
    migrations: before.filter((migration) => afterById.get(migration.id)?.name === migration.name),
    pathAfter: (migration) => afterById.get(migration.id)?.path ?? migration.path,
  });
  // Registered after the baseline was written: later edits to these would go unnoticed.
  const uncovered = after
    .filter(({ id }) => !beforeIds.has(id))
    .filter((row) => !unregistered.has(row));
  const refused = startupMigrationHistoryProblem(after.filter((row) => !unregistered.has(row)));

  const types = yield* Effect.forEach(TYPE_SOURCES, (source) =>
    Effect.gen(function* () {
      const read = (text: string, from: string) =>
        parsed(`${from}の ${source.name}`, () => declaredTypes(text, source.name));
      const known = new Set(
        yield* read(yield* gitOutput(root, ["show", `${baseline.commit}:${source.path}`]), "基準"),
      );
      const own = new Set(
        yield* read(yield* fs.readFileString(path.join(root, source.path)), "フォーク"),
      );
      const missing = (yield* read(
        yield* gitOutput(root, ["show", `${to}:${source.path}`]),
        "上流",
      ))
        .filter((type) => !own.has(type))
        .map((type) => ({ label: source.label, type, isNew: !known.has(type) }));
      return missing;
    }),
  ).pipe(Effect.map((found) => found.flat()));

  const sections = [
    {
      title: "登録していない migration（1 件でもあると、この版の DB は引き取れない）",
      lines: [...unregistered].map(named),
    },
    {
      title: "番号か名前が変わった、または消えた migration",
      lines: moved.map((migration) => {
        const now = afterById.get(migration.id);
        return `${named(migration)} → ${now === undefined ? "なし" : named(now)}`;
      }),
    },
    {
      title: "中身が変わった migration（呼び出すコードを含む）",
      lines: edited.map(({ migration, parts }) => `${named(migration)}: ${parts.join("、")}`),
    },
    {
      title: "新しい種類（フォークにない）",
      lines: types.filter(({ isNew }) => isNew).map(({ label, type }) => `${label}: ${type}`),
    },
    {
      title: "登録済みだが、テスト用の DB にない migration（基準が古い）",
      lines: uncovered.map(named),
    },
    {
      title: "登録済みの migration だけでも、起動時の確認を通らない",
      lines: refused === undefined ? [] : [refused._tag],
    },
  ].filter(({ lines }) => lines.length > 0);
  const acknowledged = types.filter(({ isNew }) => !isNew);
  const text = [
    `基準: ${baseline.tag}（${baseline.commit}）。調べた上流: ${to.slice(0, 10)}（基準より ${behind} コミット後）`,
    ...(sections.length === 0 ? ["対応を確かめていない変化はありません。"] : []),
    ...sections.flatMap(({ title, lines }) => [
      "",
      `${title}: ${lines.length} 件`,
      ...lines.map((line) => `- ${line}`),
    ]),
    ...(acknowledged.length === 0
      ? []
      : [
          "",
          `確認済みで、フォークが読み飛ばす種類: ${acknowledged.map(({ type }) => type).join("、")}`,
        ]),
  ].join("\n");
  return {
    text,
    changes: sections.reduce((count, { lines }) => count + lines.length, 0),
  } satisfies UpstreamDatabaseReport;
});

const command = Command.make(
  "check-upstream-database",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("調べる上流のコミット。先に取得しておく（例: FETCH_HEAD）。"),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription("調べるリポジトリ。省略すると、このスクリプトのあるリポジトリ。"),
      Flag.optional,
    ),
  },
  Effect.fn("upstreamDatabase.command")(
    function* ({ ref, root: given }) {
      const path = yield* Path.Path;
      const root = Option.isSome(given)
        ? given.value
        : yield* path.fromFileUrl(new URL("..", import.meta.url));
      const report = yield* checkUpstreamDatabase({ root, ref });
      yield* Console.log(report.text);
      if (report.changes > 0) return yield* new UpstreamDatabaseChangedError(report);
    },
    Effect.tapErrorTag(["UpstreamDatabaseChangedError", "UpstreamDatabaseCheckError"], (error) =>
      Console.error(`\n${error.message}`),
    ),
  ),
).pipe(
  Command.withDescription(
    "上流の DB の変化を調べる。変化なしは 0、変化ありは 2、確かめられなければ 1 で終わる。",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
