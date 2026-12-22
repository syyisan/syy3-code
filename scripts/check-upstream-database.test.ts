import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { migrationManifest } from "@t3tools/shared/databaseMigrationHistory";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { checkUpstreamDatabase } from "./check-upstream-database.ts";
import { declaredTypes } from "./lib/upstream-schema.ts";

const SHARED_IDS = 80;
const PERSISTENCE = "apps/server/src/persistence";
const FIXTURES = `${PERSISTENCE}/testkit/upstreamDatabases`;

interface Upstream {
  readonly migrations: ReadonlyArray<readonly [id: number, name: string]>;
  readonly events: ReadonlyArray<string>;
  readonly items: ReadonlyArray<string>;
  /** The body of the helper migration 81 calls. */
  readonly searchText?: string;
  readonly unrelated?: string;
  readonly migrationComment?: string;
  /** Replaces files of `packages/shared/src`. */
  readonly shared?: Record<string, string>;
}

const upstreamFiles = (upstream: Upstream): Record<string, string> => {
  const file = (id: number, name: string) =>
    `./Migrations/${String(id).padStart(3, "0")}_${name}.ts`;
  return {
    [`${PERSISTENCE}/Migrations.ts`]: `const migrationEntries = [${upstream.migrations
      .map(([id, name]) => `[${id}, "${name}", () => import("${file(id, name)}")]`)
      .join(",\n")}] as const;`,
    ...Object.fromEntries(
      upstream.migrations.map(([id, name]) => [
        `${PERSISTENCE}/${file(id, name).slice(2)}`,
        id === 81
          ? `import { indexed } from "@t3tools/shared/search";\n// ${upstream.migrationComment ?? ""}\nexport default indexed("${name}");`
          : `export default "${name}";`,
      ]),
    ),
    "packages/shared/src/search.ts": `import { strip } from "./strip.ts";
export const indexed = (text: string) => strip(text);
export const unrelated = "${upstream.unrelated ?? ""}";`,
    "packages/shared/src/strip.ts": `export function strip(text: string) { return ${upstream.searchText ?? "text"}; }`,
    ...Object.fromEntries(
      Object.entries(upstream.shared ?? {}).map(([name, text]) => [
        `packages/shared/src/${name}`,
        text,
      ]),
    ),
    [`${PERSISTENCE}/OrchestrationEventStore.ts`]: `const ProjectEventType = Schema.Literals(["project.created"]);`,
    "packages/contracts/src/orchestrationV2.ts": `
const Card = { type: Schema.Literal("card"), nested: Schema.Struct({ type: Schema.Literal("inner") }) } as const;
function items(time) { return Schema.Union([Schema.Struct({ ...Card }), ${upstream.items
      .map((type) => `Schema.Struct({ type: Schema.Literal("${type}") })`)
      .join(", ")}]); }
export const OrchestrationV2TurnItem = items(Schema.DateTimeUtc);
export const OrchestrationV2DomainEvent = Schema.Union([Schema.Struct({ type: Schema.Literals([${upstream.events
      .map((type) => `"${type}"`)
      .join(", ")}]) })]);`,
  };
};

const shared = migrationManifest.filter(([id]) => id <= SHARED_IDS);
const known: Upstream = {
  migrations: [...shared, [81, "ProjectionMessageSearchText"], [82, "TurnItemConversationIndex"]],
  events: ["thread.created"],
  items: ["error"],
};

/** Commits `before`, takes its database as the baseline, commits `after`, and checks it. */
const checkChange = Effect.fn(function* (before: Upstream, after: Upstream) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-database-" });
  const git = (...args: ReadonlyArray<string>) =>
    spawner.string(ChildProcess.make("git", [...args], { cwd: root }));
  const write = (files: Record<string, string>) =>
    Effect.forEach(Object.entries(files), ([name, contents]) =>
      fs
        .makeDirectory(path.dirname(path.join(root, name)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(root, name), contents))),
    );
  const commit = Effect.fn(function* (upstream: Upstream) {
    yield* write(upstreamFiles(upstream));
    yield* git("add", "-A");
    yield* git("commit", "-qm", "upstream", "--allow-empty");
    return (yield* git("rev-parse", "HEAD")).trim();
  });
  yield* git("init", "-q");
  yield* git("config", "user.name", "Test");
  yield* git("config", "user.email", "test@example.invalid");
  const baseline = yield* commit(before);
  const ref = yield* commit(after);
  // The files on disk stand for this fork, which knows what the baseline does.
  yield* write(upstreamFiles(before));
  yield* write({
    [`${FIXTURES}/v1.sql`]: [
      `-- The empty database upstream T3 Code v1 (${baseline.slice(0, 10)}) creates.`,
      ...before.migrations.map(
        ([id, name]) =>
          `INSERT INTO "effect_sql_migrations" VALUES (${id}, '2026-01-01 00:00:00', '${name}');`,
      ),
    ].join("\n"),
  });
  return { root, ref, baseline, report: yield* checkUpstreamDatabase({ root, ref }) };
});

const provide = Effect.provide(NodeServices.layer);

describe("checkUpstreamDatabase", () => {
  it.effect("reports nothing for changes that do not reach the database", () =>
    Effect.gen(function* () {
      const { report } = yield* checkChange(known, {
        ...known,
        unrelated: "changed",
        migrationComment: "reworded",
      });
      assert.equal(report.changes, 0, report.text);
    }).pipe(Effect.scoped, provide),
  );

  it.effect("reports new migrations, edited ones, and new types", () =>
    Effect.gen(function* () {
      const { report } = yield* checkChange(known, {
        migrations: [...known.migrations, [900, "NotInThisFork"]],
        events: [...known.events, "thread.new"],
        items: [...known.items, "new_card"],
        searchText: "text.trim()",
      });
      assert.equal(report.changes, 4, report.text);
      assert.include(report.text, "- 900_NotInThisFork");
      assert.include(
        report.text,
        "- 81_ProjectionMessageSearchText: packages/shared/src/strip.ts の strip",
      );
      assert.include(report.text, "- イベント: thread.new");
      assert.include(report.text, "- turn item: new_card");
    }).pipe(Effect.scoped, provide),
  );

  const search = "export const indexed = (text: string) => ";
  const stripped = (value: string) =>
    `export const strip = 0;\nexport const indexed = "${value}";\nglobalThis.mode = "${value}";`;
  it.effect.each<readonly [string, (value: string) => Record<string, string>]>([
    [
      "export *",
      (value) => ({ "search.ts": 'export * from "./strip.ts";', "strip.ts": stripped(value) }),
    ],
    [
      "export * of export *",
      (value) => ({
        "search.ts": 'export * from "./middle.ts";',
        "middle.ts": 'export * from "./strip.ts";',
        "strip.ts": `export const indexed = "${value}";`,
      }),
    ],
    ["an enum", (value) => ({ "search.ts": `enum Mode { A = "${value}" }\n${search}Mode.A;` })],
    [
      "destructuring",
      (value) => ({ "search.ts": `const { a: [mode] } = { a: ["${value}"] };\n${search}mode;` }),
    ],
    [
      "a statement that runs on load",
      (value) => ({ "search.ts": `let mode = "";\nmode = "${value}";\n${search}mode;` }),
    ],
    [
      "an import only for its effects",
      (value) => ({
        "search.ts": `import "./strip.ts";\n${search}text;`,
        "strip.ts": stripped(value),
      }),
    ],
    [
      "an import while running",
      (value) => ({ "search.ts": `${search}import("./strip.ts");`, "strip.ts": stripped(value) }),
    ],
    [
      "a statement of a module that only passes a name on",
      (value) => ({
        "search.ts": `export { indexed } from "./strip.ts";\nglobalThis.mode = "${value}";`,
        "strip.ts": `${search}text;`,
      }),
    ],
    [
      "an import for its effects in a module that only passes names on",
      (value) => ({
        "search.ts": 'import "./setup.ts";\nexport * from "./strip.ts";',
        "setup.ts": `globalThis.mode = "${value}";`,
        "strip.ts": `${search}text;`,
      }),
    ],
    [
      "an export * after a module that only imports the name",
      (value) => ({
        "search.ts": 'export * from "./user.ts";\nexport * from "./strip.ts";',
        "user.ts": 'import { indexed } from "./other.ts";\nexport const own = () => indexed;',
        "other.ts": "export const indexed = 0;",
        "strip.ts": `export const indexed = "${value}";`,
      }),
    ],
    [
      "a variable nothing uses, set by a call",
      (value) => ({ "search.ts": `const _init = register("${value}");\n${search}text;` }),
    ],
    ...[
      ["import *", 'import * as strip from "./middle.ts";\n', "strip.mode"],
      ["an import while running", "", 'import("./middle.ts")'],
      ["export * as", 'import { strip } from "./names.ts";\n', "strip.mode"],
    ].flatMap(([name, head, body]) =>
      ['export { mode } from "./strip.ts";', 'export * as mode from "./strip.ts";'].map(
        (middle): readonly [string, (value: string) => Record<string, string>] => [
          `${name} of a module with ${middle}`,
          (value) => ({
            "search.ts": `${head}${search}${body};`,
            "names.ts": 'export * as strip from "./middle.ts";',
            "middle.ts": middle,
            "strip.ts": `export const mode = "${value}";`,
          }),
        ],
      ),
    ),
  ])("reports a change behind %s", ([, files]) =>
    Effect.gen(function* () {
      const { report } = yield* checkChange(
        { ...known, shared: files("before") },
        { ...known, shared: files("after") },
      );
      assert.equal(report.changes, 1, report.text);
      assert.include(report.text, "- 81_ProjectionMessageSearchText: packages/shared/src/");
    }).pipe(Effect.scoped, provide),
  );

  it.effect("reports a renamed migration, and a registered one the baseline does not have", () =>
    Effect.gen(function* () {
      const { report } = yield* checkChange(known, {
        ...known,
        migrations: [
          ...shared,
          [81, "ProjectionMessageSearchText"],
          [82, "RenamedUpstream"],
          [83, "CommandReadIndexes"],
        ],
      });
      assert.include(report.text, "- 82_TurnItemConversationIndex → 82_RenamedUpstream");
      assert.include(report.text, "- 82_RenamedUpstream");
      assert.match(report.text, /基準が古い）: 1 件\n- 83_CommandReadIndexes/);
    }).pipe(Effect.scoped, provide),
  );

  it.effect("needs no commit but the newest database's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, ref } = yield* checkChange(known, known);
      yield* fs.writeFileString(
        `${root}/${FIXTURES}/v0.sql`,
        `-- The empty database upstream T3 Code v0 (0123456789) creates.\nINSERT INTO "effect_sql_migrations" VALUES (1, '2026-01-01 00:00:00', 'OrchestrationEvents');`,
      );
      assert.equal((yield* checkUpstreamDatabase({ root, ref })).changes, 0);
    }).pipe(Effect.scoped, provide),
  );

  it.effect("exits with 0, 2, and 1 for no change, a change, and a failed check", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const script = yield* path.fromFileUrl(
        new URL("./check-upstream-database.ts", import.meta.url),
      );
      const { root, ref, baseline } = yield* checkChange(known, {
        ...known,
        events: [...known.events, "thread.new"],
      });
      const run = (commit: string) =>
        spawner.exitCode(
          ChildProcess.make(process.execPath, [script, "--root", root, commit], {
            stdout: "ignore",
            stderr: "ignore",
          }),
        );
      const codes = yield* Effect.forEach([baseline, ref, "missing"], run, { concurrency: 3 });
      assert.deepEqual(codes.map(Number), [0, 2, 1]);
    }).pipe(Effect.scoped, provide),
  );

  it.effect("fails when the ref is not after the baseline", () =>
    Effect.gen(function* () {
      const { root, ref, baseline } = yield* checkChange(known, known);
      // The database now says it comes from the later commit.
      const fs = yield* FileSystem.FileSystem;
      const fixture = `${root}/${FIXTURES}/v1.sql`;
      const sql = yield* fs.readFileString(fixture);
      yield* fs.writeFileString(fixture, sql.replace(baseline.slice(0, 10), ref.slice(0, 10)));
      const older = yield* Effect.flip(checkUpstreamDatabase({ root, ref: baseline }));
      assert.include(older.message, "より後の上流ではありません");
      const error = yield* Effect.flip(checkUpstreamDatabase({ root, ref: `${ref}~1^{tree}` }));
      assert.include(error.message, "確かめられませんでした");
      const orphan = (yield* (yield* ChildProcessSpawner.ChildProcessSpawner).string(
        ChildProcess.make("git", ["commit-tree", `${ref}^{tree}`, "-m", "other history"], {
          cwd: root,
        }),
      )).trim();
      const other = yield* Effect.flip(checkUpstreamDatabase({ root, ref: orphan }));
      assert.include(other.message, "より後の上流ではありません");
    }).pipe(Effect.scoped, provide),
  );
});

describe("declaredTypes", () => {
  it("reads the member's own type, not one nested in a field", () => {
    const { "packages/contracts/src/orchestrationV2.ts": source } = upstreamFiles(known);
    assert.deepEqual(declaredTypes(source!, "OrchestrationV2TurnItem"), ["card", "error"]);
  });

  it("reads every member of a union inside the union", () => {
    const source = `const Inner = Schema.Union([Schema.Struct({ type: Schema.Literal("b") }), Schema.Struct({ type: Schema.Literals(["c", "d"]) })]);
const Items = Schema.Union([Schema.Struct({ ...Base.fields, type: Schema.Literal("a") }), Inner]);`;
    assert.deepEqual(declaredTypes(source, "Items"), ["a", "b", "c", "d"]);
  });

  it.each([
    ["a spread it cannot follow", "Schema.Struct({ ...makeCard() })"],
    [
      "a spread that can replace the type",
      'Schema.Struct({ type: Schema.Literal("a"), ...makeCard() })',
    ],
    ["mapFields", 'Schema.Struct({ type: Schema.Literal("a") }).mapFields(addTypes)'],
    ["a transformed member", 'Schema.Struct({ type: Schema.Literal("a") }).pipe(orOther)'],
    [
      "a combined type",
      'Schema.Struct({ type: Schema.Union([Schema.Literal("a"), Schema.Literal("b")]) })',
    ],
    ["an imported member", "Imported"],
    ["a list built elsewhere", "...members"],
  ])("refuses %s", (_, member) => {
    assert.throws(() => declaredTypes(`const Items = Schema.Union([${member}]);`, "Items"));
  });
});
