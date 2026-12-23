import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { copyUnsupportedSettings, listUnsupportedSettings } from "./unsupportedSettings.ts";

const temporaryFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "unsupported-settings-" });
  return { fs, path, directory, settingsPath: path.join(directory, "settings.json") };
});

it.effect("keeps one copy per content when copies run at once", () =>
  Effect.gen(function* () {
    const { fs, directory, settingsPath } = yield* temporaryFolder;
    yield* Effect.forEach(
      [{ a: 1 }, { a: 1 }, { b: 2 }, { a: 1 }, { b: 2 }],
      (dropped) => copyUnsupportedSettings(settingsPath, dropped),
      { concurrency: "unbounded" },
    );
    const copies = yield* listUnsupportedSettings(settingsPath);
    assert.sameDeepMembers(
      copies.map(({ settings }) => [...settings]),
      [["a"], ["b"]],
    );
    assert.lengthOf(yield* fs.readDirectory(directory), 2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// A folder where a copy should be cannot be read on any OS.
it.live("counts an unreadable copy as missing, and copies each content once", () =>
  Effect.gen(function* () {
    const { fs, path, directory, settingsPath } = yield* temporaryFolder;
    yield* fs.makeDirectory(path.join(directory, "settings.unsupported-unreadable.json"));
    yield* copyUnsupportedSettings(settingsPath, { a: 1 });
    const [copy, ...others] = yield* listUnsupportedSettings(settingsPath);
    assert.lengthOf(others, 0);
    assert.deepEqual(copy?.settings, ["a"]);

    // This process knows what it copied, even once that copy cannot be read either.
    yield* fs.remove(copy!.path);
    yield* fs.makeDirectory(copy!.path);
    yield* copyUnsupportedSettings(settingsPath, { a: 1 });
    assert.lengthOf(yield* fs.readDirectory(directory), 2);

    yield* fs.remove(copy!.path, { recursive: true });
    yield* copyUnsupportedSettings(settingsPath, { a: 1 });
    assert.lengthOf(yield* listUnsupportedSettings(settingsPath), 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists no copy that names no setting", () =>
  Effect.gen(function* () {
    const { fs, path, directory, settingsPath } = yield* temporaryFolder;
    for (const [name, contents] of [
      ["broken", '{ "a": '],
      ["list", "[1]"],
      ["empty", "{}"],
    ] as const) {
      yield* fs.writeFileString(
        path.join(directory, `settings.unsupported-${name}.json`),
        contents,
      );
    }
    assert.deepEqual(yield* listUnsupportedSettings(settingsPath), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists a copy only once it is written", () =>
  Effect.gen(function* () {
    const { fs, path, settingsPath } = yield* temporaryFolder;
    const events: string[] = [];
    const list = listUnsupportedSettings(settingsPath).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) => {
          events.push("list");
          return fs.readDirectory(directory, options);
        },
      }),
    );
    const listing = yield* Deferred.make<Effect.Success<typeof list>>();
    yield* copyUnsupportedSettings(settingsPath, { a: 1 }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        open: Effect.fnUntraced(function* (filePath, options) {
          const file = yield* fs.open(filePath, options);
          return Object.assign(Object.create(file) as typeof file, {
            writeAll: Effect.fnUntraced(function* (bytes: Uint8Array) {
              yield* list.pipe(
                Effect.flatMap((copies) => Deferred.succeed(listing, copies)),
                Effect.forkDetach({ startImmediately: true }),
              );
              yield* file.writeAll(bytes);
              events.push("written");
            }),
          });
        }),
      }),
    );
    assert.deepEqual(
      (yield* Deferred.await(listing)).map(({ settings }) => settings),
      [["a"]],
    );
    assert.deepEqual(events, ["written", "list"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
