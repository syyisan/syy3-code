import * as NodeServices from "@effect/platform-node/NodeServices";
import { UPSTREAM_PROFILE_NAMES } from "@t3tools/shared/appIdentity";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import { clearStaleGpuCaches, resolveUserDataPath } from "./DesktopUserData.ts";

it.effect.each(UPSTREAM_PROFILE_NAMES)(
  "preserves Windows credential keys from %s without copying browser databases",
  (sourceName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-profile-" });
      const source = path.join(directory, sourceName);
      const destination = path.join(directory, "syy3code-v2");
      const state = '{"os_crypt":{"encrypted_key":"test-encrypted-key"}}';
      yield* fs.makeDirectory(path.join(source, "IndexedDB"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "Local State"), state);
      yield* fs.writeFileString(path.join(source, "IndexedDB", "LOCK"), "V1 owns this database");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(yield* fs.readFileString(path.join(destination, "Local State")), state);
      assert.equal(yield* fs.readFileString(path.join(source, "Local State")), state);
      assert.isFalse(yield* fs.exists(path.join(destination, "IndexedDB")));
      yield* fs.writeFileString(path.join(destination, "Local State"), "existing V2 state");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(destination, "Local State")),
        "existing V2 state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "picks the newest upstream Local State by file mtime under DesktopPreReadyFileSystem",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-newest-state-" });
      const olderState = path.join(directory, "t3code-v2", "Local State");
      const newerState = path.join(directory, "M3 Code", "Local State");
      yield* fs.makeDirectory(path.dirname(olderState), { recursive: true });
      yield* fs.makeDirectory(path.dirname(newerState), { recursive: true });
      yield* fs.writeFileString(olderState, '{"os_crypt":{"encrypted_key":"older"}}');
      yield* fs.writeFileString(newerState, '{"os_crypt":{"encrypted_key":"newer"}}');
      yield* fs.utimes(
        olderState,
        DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")),
        DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")),
      );
      yield* fs.utimes(
        newerState,
        DateTime.toDateUtc(DateTime.makeUnsafe("2026-02-01T00:00:00.000Z")),
        DateTime.toDateUtc(DateTime.makeUnsafe("2026-02-01T00:00:00.000Z")),
      );

      const resolved = yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

      assert.equal(resolved, path.join(directory, "syy3code-v2"));
      assert.equal(
        yield* fs.readFileString(path.join(resolved, "Local State")),
        '{"os_crypt":{"encrypted_key":"newer"}}',
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["read", "write"] as const)(
  "continues without fatal error when %s of upstream Local State fails",
  (stage) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const appDataDirectory = "/appdata";
      const fileSystem = FileSystem.makeNoop({
        exists: () => Effect.succeed(false),
        stat: (filePath) =>
          filePath.includes("t3code-v2")
            ? Effect.succeed({
                type: "File",
                mtime: Option.some(
                  DateTime.toDateUtc(DateTime.makeUnsafe("2026-02-01T00:00:00.000Z")),
                ),
                atime: Option.none(),
                birthtime: Option.none(),
                dev: 0n,
                rdev: Option.none(),
                ino: Option.none(),
                mode: 0o644,
                nlink: Option.none(),
                uid: Option.none(),
                gid: Option.none(),
                size: ByteSize.bytes(10),
                blksize: Option.none(),
                blocks: Option.none(),
              })
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: filePath,
                }),
              ),
        readFileString: (filePath) =>
          stage === "read"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: filePath,
                }),
              )
            : Effect.succeed('{"os_crypt":{}}'),
        makeDirectory: () => Effect.void,
        writeFileString: (filePath) =>
          stage === "write"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                  pathOrDescriptor: filePath,
                }),
              )
            : Effect.void,
      });

      const resolved = yield* resolveUserDataPath({
        appDataDirectory,
        isDevelopment: false,
        platform: "win32",
      }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

      assert.equal(resolved, path.join(appDataDirectory, "syy3code-v2"));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([
  { profile: "written by Electron 44.10.0", marker: "44.10.0" },
  { profile: "with no recorded Electron version", marker: undefined },
])("clears GPU caches $profile once when Electron 44.10.1 starts", ({ marker }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-gpu-cache-" });
    for (const name of gpuCacheDirectories) {
      yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
    }
    yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
    yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
    yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
    if (marker !== undefined) {
      yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
    }

    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

    const survivingCaches: Array<string> = [];
    for (const name of gpuCacheDirectories) {
      if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
    }
    assert.deepStrictEqual(survivingCaches, []);
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
      "profile",
    );
    assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps GPU caches built on the first launch of a fresh install", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appData = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-fresh-" });
    const userDataPath = path.join(appData, "t3code-v2");

    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("retries on the next launch when a GPU cache cannot be removed", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    const fileSystem = FileSystem.makeNoop({
      remove: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: path,
          }),
        ),
      writeFileString: (path) =>
        Effect.sync(() => {
          writes.push(path);
        }),
    });

    yield* clearStaleGpuCaches({ userDataPath: "/profile", electronVersion: "44.10.1" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    assert.deepStrictEqual(writes, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
