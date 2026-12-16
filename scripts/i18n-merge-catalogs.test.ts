import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type Catalog,
  I18nCatalogError,
  diffCatalog,
  diffCatalogs,
  i18nMergeCatalogsCommand,
  keySchemesDiffer,
  mergeCatalog,
  mergeCatalogs,
  mergeLocale,
} from "./i18n-merge-catalogs.ts";

describe("mergeCatalog", () => {
  it("keeps a fork translation upstream did not touch, whatever order the keys moved to", () => {
    const base = { a: "あ", b: "い", c: "う" };
    const ours = { a: "あ", b: "フォーク訳", c: "う" };
    const theirs = { c: "う", b: "い", a: "あ" };

    const { merged, conflicts } = mergeCatalog(base, ours, theirs);

    assert.deepStrictEqual(merged, ours);
    assert.deepStrictEqual(Object.keys(merged), ["a", "b", "c"]);
    assert.deepStrictEqual(conflicts, []);
  });

  it("takes an upstream translation the fork did not touch", () => {
    const base = { a: "古い" };

    const { merged, conflicts } = mergeCatalog(base, base, { a: "新しい" });

    assert.deepStrictEqual(merged, { a: "新しい" });
    assert.deepStrictEqual(conflicts, []);
  });

  it("adds the keys upstream added after the fork's own, and drops the ones it removed", () => {
    const base = { a: "あ", gone: "消える" };
    const ours = { a: "あ", gone: "消える", mine: "自分" };
    const theirs = { a: "あ", added: "追加" };

    const { merged } = mergeCatalog(base, ours, theirs);

    assert.deepStrictEqual(Object.entries(merged), [
      ["a", "あ"],
      ["mine", "自分"],
      ["added", "追加"],
    ]);
  });

  it("keeps the fork's value and reports the key when both sides changed it differently", () => {
    const base = { a: "元" };

    const { merged, conflicts } = mergeCatalog(base, { a: "フォーク" }, { a: "上流" });

    assert.deepStrictEqual(merged, { a: "フォーク" });
    assert.deepStrictEqual(conflicts, ["a"]);
  });

  it("compares JSX entries by content", () => {
    const entry = ["テキスト", { t: "strong", c: ["太字"] }];
    const base = { a: entry };

    const { merged, conflicts } = mergeCatalog(
      base,
      { a: [...entry] },
      { a: JSON.parse(JSON.stringify(entry)) },
    );

    assert.deepStrictEqual(merged, base);
    assert.deepStrictEqual(conflicts, []);
  });
});

describe("mergeLocale", () => {
  it("follows the merged source: drops removed keys and fills new ones with the English value", () => {
    const source = { a: "A", fresh: "Fresh" };
    const base = { a: "あ", stale: "古い" };

    const result = mergeLocale(source, base, base, { a: "あ", stale: "古い" });

    assert.deepStrictEqual(result.catalog, { a: "あ", fresh: "Fresh" });
    assert.deepStrictEqual(result.dropped, ["stale"]);
    assert.deepStrictEqual(result.untranslated, ["fresh"]);
  });

  it("keeps an upstream translation of a new key over the English fill", () => {
    const source = { a: "A", fresh: "Fresh" };

    const result = mergeLocale(source, { a: "あ" }, { a: "あ" }, { a: "あ", fresh: "新しい" });

    assert.deepStrictEqual(result.catalog, { a: "あ", fresh: "新しい" });
    assert.deepStrictEqual(result.untranslated, []);
  });
});

describe("keySchemesDiffer", () => {
  it("accepts catalogs that mostly share their keys and flags re-hashed ones", () => {
    const ours = { a: "A", b: "B", c: "C", d: "D" };

    assert.isFalse(keySchemesDiffer(ours, { a: "A", b: "B", c: "C", e: "E" }));
    assert.isTrue(keySchemesDiffer(ours, { x: "A", y: "B", z: "C", a: "A" }));
    assert.isFalse(keySchemesDiffer(ours, {}));
  });
});

describe("diffCatalog", () => {
  it("reports added, removed and changed keys and ignores a moved line", () => {
    const from = { a: "あ", b: "い", c: "う" };
    const to = { c: "う", a: "変更", d: "え" };

    assert.deepStrictEqual(diffCatalog(from, to), {
      added: ["d"],
      removed: ["b"],
      changed: ["a"],
    });
    assert.deepStrictEqual(diffCatalog(from, { c: "う", b: "い", a: "あ" }), {
      added: [],
      removed: [],
      changed: [],
    });
  });
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "i18n-merge-" });

  const gitExitCode = (...args: Array<string>) =>
    spawner
      .exitCode(
        ChildProcess.make(
          "git",
          [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
          { cwd: root },
        ),
      )
      .pipe(Effect.map(Number));
  const git = Effect.fn("git")(function* (...args: Array<string>) {
    assert.strictEqual(yield* gitExitCode(...args), 0, `git ${args.join(" ")}`);
  });
  const head = spawner
    .string(ChildProcess.make("git", ["rev-parse", "HEAD"], { cwd: root }))
    .pipe(Effect.map((sha) => sha.trim()));
  const catalogFile = (app: string, locale: string) =>
    path.join(root, "apps", app, "src/i18n/translations", `${locale}.json`);
  const writeConfig = (
    app: string,
    locales: ReadonlyArray<string>,
    output = "src/i18n/translations/[locale].json",
  ) =>
    fs.writeFileString(
      path.join(root, "apps", app, "gt.config.json"),
      JSON.stringify({ defaultLocale: "en", locales, files: { gt: { output } } }),
    );
  const writeApp = Effect.fn("writeApp")(function* (
    app: string,
    catalogs: Record<string, Catalog>,
  ) {
    yield* fs.makeDirectory(path.join(root, "apps", app, "src/i18n/translations"), {
      recursive: true,
    });
    yield* writeConfig(app, ["ja"]);
    for (const [locale, catalog] of Object.entries(catalogs)) {
      yield* fs.writeFileString(catalogFile(app, locale), `${JSON.stringify(catalog, null, 2)}\n`);
    }
  });
  const readCatalogFile = (app: string, locale: string) =>
    fs.readFileString(catalogFile(app, locale));

  // `empty` has no catalogs, `base` has both apps, and `upstream` adds a web key and re-hashes `second`.
  yield* git("init", "-q", "-b", "main");
  yield* fs.writeFileString(path.join(root, "README.md"), "x\n");
  yield* git("add", "-A");
  yield* git("commit", "-q", "-m", "empty");
  const empty = yield* head;
  yield* writeApp("web", { en: { a: "A", b: "B" }, ja: { a: "あ", b: "い" } });
  yield* writeApp("second", { en: { a: "A" }, ja: { a: "あ" } });
  yield* git("add", "-A");
  yield* git("commit", "-q", "-m", "base");
  const base = yield* head;
  yield* git("checkout", "-q", "-b", "upstream");
  yield* writeApp("web", { en: { a: "A", b: "B", c: "C" }, ja: { a: "あ", b: "い", c: "う" } });
  yield* writeApp("second", { en: { x: "A", y: "B", z: "C" }, ja: { x: "あ", y: "い", z: "う" } });
  yield* git("add", "-A");
  yield* git("commit", "-q", "-m", "upstream");
  yield* git("checkout", "-q", "main");

  return {
    root,
    empty,
    refs: { base, ours: "HEAD", theirs: "upstream" },
    git,
    gitExitCode,
    writeConfig,
    writeApp,
    catalogFile,
    readCatalogFile,
    writeCatalogText: (app: string, locale: string, text: string) =>
      fs.writeFileString(catalogFile(app, locale), text),
    removeCatalog: (app: string, locale: string) => fs.remove(catalogFile(app, locale)),
    removeConfig: (app: string) => fs.remove(path.join(root, "apps", app, "gt.config.json")),
  };
});

/** Fails the chosen file operation on any path `matches` accepts, as a full disk or a locked file would. */
const failingFileSystem = (
  operation: "writeFileString" | "rename",
  matches: (target: string) => boolean,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const failure = (target: string) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: operation,
        description: "No space left on device",
        pathOrDescriptor: target,
      });
    return {
      ...fs,
      writeFileString:
        operation === "writeFileString"
          ? (target, data, options) =>
              matches(target)
                ? Effect.fail(failure(target))
                : fs.writeFileString(target, data, options)
          : fs.writeFileString,
      rename:
        operation === "rename"
          ? (from, to) => (matches(to) ? Effect.fail(failure(to)) : fs.rename(from, to))
          : fs.rename,
    } satisfies FileSystem.FileSystem;
  });

const runCli = Command.runWith(i18nMergeCatalogsCommand, { version: "0.0.0" });

it.layer(NodeServices.layer)("i18n-merge-catalogs commands", (it) => {
  it.effect("reads the committed catalogs of an app through git", () =>
    runCli(["diff", "--from", "HEAD", "--to", "HEAD", "--app", "desktop"]),
  );

  it.effect("merges an app by key when the working tree matches the commit", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;

      yield* mergeCatalogs(repo.root, ["web"], repo.refs);

      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
        a: "A",
        b: "B",
        c: "C",
      });
      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "ja")), {
        a: "あ",
        b: "い",
        c: "う",
      });
    }),
  );

  it.effect("writes nothing when a later app has a different key scheme", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const before = yield* repo.readCatalogFile("web", "ja");

      const error = yield* mergeCatalogs(repo.root, ["web", "second"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.include(error.target, "second");
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), before);
      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
        a: "A",
        b: "B",
      });
    }),
  );

  it.effect("refuses to overwrite an uncommitted translation edit and keeps it", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const edited = `${JSON.stringify({ a: "あ", b: "手直し" }, null, 2)}\n`;
      yield* repo.writeCatalogText("web", "ja", edited);

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.include(error.target, "apps/web/src/i18n/translations/ja.json");
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), edited);
      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
        a: "A",
        b: "B",
      });
    }),
  );

  it.effect("refuses a catalog left with Git conflict markers", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const conflicted = '<<<<<<< HEAD\n{ "a": "あ" }\n=======\n{ "a": "い" }\n>>>>>>> upstream\n';
      yield* repo.writeCatalogText("web", "ja", conflicted);

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.include(error.target, "conflict markers");
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), conflicted);
    }),
  );

  it.effect("leaves every catalog alone when writing a later one fails", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.dirname(repo.catalogFile("web", "en"));
      const before = {
        en: yield* repo.readCatalogFile("web", "en"),
        ja: yield* repo.readCatalogFile("web", "ja"),
      };
      const failing = yield* failingFileSystem("writeFileString", (target) =>
        path.basename(target).startsWith("ja.json"),
      );

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.flip,
      );

      assert.instanceOf(error, I18nCatalogError);
      assert.strictEqual(error.operation, "write");
      assert.include(error.target, "apps/web/src/i18n/translations/ja.json");
      assert.strictEqual(yield* repo.readCatalogFile("web", "en"), before.en);
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), before.ja);
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "en.json",
        "ja.json",
      ]);
    }),
  );

  it.effect("restores the catalogs it already replaced when a later replace fails", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.dirname(repo.catalogFile("web", "en"));
      yield* repo.writeConfig("web", ["fr", "ja"]);
      const before = {
        en: yield* repo.readCatalogFile("web", "en"),
        ja: yield* repo.readCatalogFile("web", "ja"),
      };
      const failing = yield* failingFileSystem(
        "rename",
        (target) => target === repo.catalogFile("web", "ja"),
      );

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.flip,
      );

      assert.instanceOf(error, I18nCatalogError);
      assert.strictEqual(error.operation, "write");
      assert.include(error.target, "apps/web/src/i18n/translations/ja.json");
      assert.strictEqual(yield* repo.readCatalogFile("web", "en"), before.en);
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), before.ja);
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "en.json",
        "ja.json",
      ]);
    }),
  );

  it.effect("keeps the copy of a catalog it could not restore and says where it is", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const en = repo.catalogFile("web", "en");
      const before = yield* repo.readCatalogFile("web", "en");
      let enReplaced = false;
      const failing = yield* failingFileSystem("rename", (target) => {
        if (target !== en) return true;
        const restoring = enReplaced;
        enReplaced = true;
        return restoring;
      });

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.flip,
      );

      assert.instanceOf(error, I18nCatalogError);
      assert.strictEqual(error.operation, "restore");
      assert.include(error.target, "apps/web/src/i18n/translations/en.json.merge-old");
      assert.include(error.target, "git checkout");
      assert.strictEqual(yield* fs.readFileString(`${en}.merge-old`), before);
      assert.isFalse(yield* fs.exists(`${repo.catalogFile("web", "ja")}.merge-old`));
    }),
  );

  it.effect("says to delete a new catalog it could not remove, which git cannot restore", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const fr = repo.catalogFile("web", "fr");
      yield* repo.writeConfig("web", ["fr", "ja"]);
      const before = yield* repo.readCatalogFile("web", "en");
      const failing = yield* failingFileSystem(
        "rename",
        (target) => target === repo.catalogFile("web", "ja"),
      );

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...failing,
          remove: (target, options) =>
            target === fr
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: target,
                  }),
                )
              : fs.remove(target, options),
        }),
        Effect.flip,
      );

      assert.instanceOf(error, I18nCatalogError);
      assert.strictEqual(error.operation, "restore");
      assert.include(
        error.target,
        "apps/web/src/i18n/translations/fr.json (new in this merge; delete it)",
      );
      assert.notInclude(error.target, "git checkout");
      assert.strictEqual(yield* repo.readCatalogFile("web", "en"), before);
    }),
  );

  it.effect("restores the catalogs it already replaced when it is interrupted", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ja = repo.catalogFile("web", "ja");
      const before = {
        en: yield* repo.readCatalogFile("web", "en"),
        ja: yield* repo.readCatalogFile("web", "ja"),
      };
      const replacing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let held = false;
      const holding = {
        ...fs,
        rename: (from, to) => {
          if (to !== ja || held) return fs.rename(from, to);
          held = true;
          return Deferred.succeed(replacing, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(fs.rename(from, to)),
          );
        },
      } satisfies FileSystem.FileSystem;

      const merge = yield* Effect.forkChild(
        mergeCatalogs(repo.root, ["web"], repo.refs).pipe(
          Effect.provideService(FileSystem.FileSystem, holding),
        ),
      );
      yield* Deferred.await(replacing);
      const interrupt = yield* Effect.forkChild(Fiber.interrupt(merge));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(interrupt);

      assert.isTrue(held);
      assert.strictEqual(yield* repo.readCatalogFile("web", "en"), before.en);
      assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), before.ja);
      assert.deepStrictEqual((yield* fs.readDirectory(path.dirname(ja))).toSorted(), [
        "en.json",
        "ja.json",
      ]);
    }),
  );

  it.effect("refuses to restore a committed catalog deleted from the working tree", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(repo.catalogFile("web", "ja"));

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.include(error.target, "apps/web/src/i18n/translations/ja.json");
      assert.isFalse(yield* fs.exists(repo.catalogFile("web", "ja")));
      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
        a: "A",
        b: "B",
      });
    }),
  );

  it.effect("refuses to overwrite an untracked catalog, even an empty one", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.writeConfig("web", ["ja", "fr"]);
      yield* repo.writeCatalogText("web", "fr", "{}\n");

      const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.include(error.target, "apps/web/src/i18n/translations/fr.json");
      assert.strictEqual(yield* repo.readCatalogFile("web", "fr"), "{}\n");
      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
        a: "A",
        b: "B",
      });
    }),
  );

  it.effect(
    "refuses a catalog the index still lists as unmerged, even when its file matches HEAD",
    () =>
      Effect.gen(function* () {
        const repo = yield* fixture;
        const ours = `${JSON.stringify({ a: "あ", b: "自分" }, null, 2)}\n`;
        yield* repo.git("checkout", "-q", "-b", "other");
        yield* repo.writeCatalogText(
          "web",
          "ja",
          `${JSON.stringify({ a: "あ", b: "他" }, null, 2)}\n`,
        );
        yield* repo.git("commit", "-q", "-am", "other");
        yield* repo.git("checkout", "-q", "main");
        yield* repo.writeCatalogText("web", "ja", ours);
        yield* repo.git("commit", "-q", "-am", "ours");
        assert.notStrictEqual(yield* repo.gitExitCode("merge", "-q", "other"), 0);
        yield* repo.writeCatalogText("web", "ja", ours);

        const error = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

        assert.instanceOf(error, I18nCatalogError);
        assert.include(error.operation, "unresolved");
        assert.include(error.target, "apps/web/src/i18n/translations/ja.json");
        assert.strictEqual(yield* repo.readCatalogFile("web", "ja"), ours);
        assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "en")), {
          a: "A",
          b: "B",
        });
      }),
  );

  it.effect("creates a catalog neither HEAD nor the working tree has", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.writeConfig("web", ["ja", "fr"]);

      yield* mergeCatalogs(repo.root, ["web"], repo.refs);

      assert.deepStrictEqual(JSON.parse(yield* repo.readCatalogFile("web", "fr")), {
        a: "A",
        b: "B",
        c: "C",
      });
    }),
  );

  it.effect("treats a catalog a valid ref does not have as empty", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;

      const lines = yield* diffCatalogs(repo.root, ["web"], { from: repo.empty, to: "HEAD" });

      assert.strictEqual(lines[0], "web/en: +2 -0 ~0");
      assert.include(lines, '  + a "A"');
      assert.include(lines, '  + b "B"');
    }),
  );

  it.effect("lists the added, removed and changed keys of each locale", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.writeApp("web", { en: { a: "A", c: "C" }, ja: { a: "変更", c: "う" } });

      const lines = yield* diffCatalogs(repo.root, ["web"], {
        from: repo.refs.base,
        to: "worktree",
      });

      assert.deepStrictEqual(
        lines.filter((line) => line.startsWith("web/ja") || line.startsWith("  ")),
        [
          '  + c "C"',
          '  - b "B"',
          "web/ja: +1 -1 ~1",
          '  + c "う"',
          '  - b "い"',
          '  ~ a "あ" -> "変更"',
        ],
      );
    }),
  );

  it.effect("compares a locale only one of two past refs has, whatever the working tree has", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.git("checkout", "-q", "-b", "with-fr");
      yield* repo.writeConfig("web", ["ja", "fr"]);
      yield* repo.writeCatalogText("web", "fr", JSON.stringify({ a: "Ah", b: "Bé" }));
      yield* repo.git("add", "-A");
      yield* repo.git("commit", "-q", "-m", "add fr");
      yield* repo.git("checkout", "-q", "main");

      const added = yield* diffCatalogs(repo.root, ["web"], {
        from: repo.refs.base,
        to: "with-fr",
      });
      const removed = yield* diffCatalogs(repo.root, ["web"], {
        from: "with-fr",
        to: repo.refs.base,
      });

      assert.deepStrictEqual(added, [
        "web/en: +0 -0 ~0",
        "web/ja: +0 -0 ~0",
        "web/fr: +2 -0 ~0",
        '  + a "Ah"',
        '  + b "Bé"',
      ]);
      assert.deepStrictEqual(removed, [
        "web/en: +0 -0 ~0",
        "web/ja: +0 -0 ~0",
        "web/fr: +0 -2 ~0",
        '  - a "Ah"',
        '  - b "Bé"',
      ]);
    }),
  );

  it.effect("reads each ref by its own output path when the catalogs moved", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.git("checkout", "-q", "-b", "moved");
      yield* repo.git("mv", "apps/web/src/i18n/translations", "apps/web/locales");
      yield* repo.writeConfig("web", ["ja"], "locales/[locale].json");
      yield* repo.git("add", "-A");
      yield* repo.git("commit", "-q", "-m", "move catalogs");
      yield* repo.git("checkout", "-q", "main");

      const lines = yield* diffCatalogs(repo.root, ["web"], {
        from: repo.refs.base,
        to: "moved",
      });

      assert.deepStrictEqual(lines, ["web/en: +0 -0 ~0", "web/ja: +0 -0 ~0"]);
    }),
  );

  it.effect("lists a locale the working tree dropped from its config and files as removed", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.writeConfig("web", ["ja", "fr"]);
      yield* repo.writeCatalogText("web", "fr", JSON.stringify({ a: "Ah", b: "Bé" }));
      yield* repo.git("add", "-A");
      yield* repo.git("commit", "-q", "-m", "add fr");
      yield* repo.writeConfig("web", ["ja"]);
      yield* repo.removeCatalog("web", "fr");

      const lines = yield* diffCatalogs(repo.root, ["web"], { from: "HEAD", to: "worktree" });

      assert.deepStrictEqual(lines, [
        "web/en: +0 -0 ~0",
        "web/ja: +0 -0 ~0",
        "web/fr: +0 -2 ~0",
        '  - a "Ah"',
        '  - b "Bé"',
      ]);
    }),
  );

  it.effect("lists a locale only the working tree has as added", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.writeConfig("web", ["ja", "fr"]);
      yield* repo.writeCatalogText("web", "fr", JSON.stringify({ a: "Ah", b: "Bé" }));

      const lines = yield* diffCatalogs(repo.root, ["web"], { from: "HEAD", to: "worktree" });

      assert.deepStrictEqual(lines, [
        "web/en: +0 -0 ~0",
        "web/ja: +0 -0 ~0",
        "web/fr: +2 -0 ~0",
        '  + a "Ah"',
        '  + b "Bé"',
      ]);
    }),
  );

  it.effect("reads the working tree by the ref's config when it has no config of its own", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.removeConfig("web");
      yield* repo.removeCatalog("web", "ja");

      const lines = yield* diffCatalogs(repo.root, ["web"], { from: "HEAD", to: "worktree" });

      assert.deepStrictEqual(lines, [
        "web/en: +0 -0 ~0",
        "web/ja: +0 -2 ~0",
        '  - a "あ"',
        '  - b "い"',
      ]);
    }),
  );

  it.effect("reads a ref without a config by the working tree's config", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;

      const lines = yield* diffCatalogs(repo.root, ["web"], { from: repo.empty, to: "worktree" });

      assert.deepStrictEqual(lines, [
        "web/en: +2 -0 ~0",
        '  + a "A"',
        '  + b "B"',
        "web/ja: +2 -0 ~0",
        '  + a "あ"',
        '  + b "い"',
      ]);
    }),
  );

  it.effect("says so when neither side configures an app, instead of printing nothing", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;

      const refs = yield* diffCatalogs(repo.root, ["web"], { from: repo.empty, to: repo.empty });
      const worktree = yield* diffCatalogs(repo.root, ["desktop", "web"], {
        from: repo.empty,
        to: "worktree",
      });

      assert.deepStrictEqual(refs, ["web: no GT config on either side"]);
      assert.strictEqual(worktree[0], "desktop: no GT config on either side");
      assert.strictEqual(worktree[1], "web/en: +2 -0 ~0");
    }),
  );

  it.effect("still fails a merge when the working tree lacks the config or an --ours catalog", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;
      yield* repo.removeCatalog("web", "ja");

      const catalog = yield* mergeCatalogs(repo.root, ["web"], {
        ...repo.refs,
        ours: "worktree",
      }).pipe(Effect.flip);
      yield* repo.removeConfig("web");
      const config = yield* mergeCatalogs(repo.root, ["web"], repo.refs).pipe(Effect.flip);

      assert.instanceOf(catalog, I18nCatalogError);
      assert.strictEqual(catalog.message, "Could not read apps/web/src/i18n/translations/ja.json.");
      assert.instanceOf(config, I18nCatalogError);
      assert.strictEqual(config.message, "Could not read apps/web/gt.config.json.");
    }),
  );

  it.effect("rejects a ref that does not resolve instead of reading it as empty", () =>
    Effect.gen(function* () {
      const repo = yield* fixture;

      const error = yield* diffCatalogs(repo.root, ["web"], {
        from: "no-such-ref",
        to: "HEAD",
      }).pipe(Effect.flip);

      assert.instanceOf(error, I18nCatalogError);
      assert.strictEqual(error.operation, "resolve");
      assert.include(error.target, "no-such-ref");
    }),
  );
});
