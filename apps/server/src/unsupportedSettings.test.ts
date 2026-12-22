import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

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

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "adds no copy while an earlier one cannot be read",
  () =>
    Effect.gen(function* () {
      const { fs, settingsPath } = yield* temporaryFolder;
      yield* copyUnsupportedSettings(settingsPath, { a: 1 });
      const [copy] = yield* listUnsupportedSettings(settingsPath);
      yield* fs.chmod(copy!.path, 0o000);
      const error = yield* Effect.flip(copyUnsupportedSettings(settingsPath, { a: 1 }));
      assert.equal(error.reason._tag, "PermissionDenied");
      yield* fs.chmod(copy!.path, 0o600);
      yield* copyUnsupportedSettings(settingsPath, { a: 1 });
      assert.deepEqual(yield* listUnsupportedSettings(settingsPath), [copy!]);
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
