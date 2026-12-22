// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AppImageUpdater, autoUpdater, type CancellationToken } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "syy3code",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const nodeFs = NodeModule.createRequire(import.meta.url)("node:fs") as {
  linkSync: (from: string, to: string) => void;
};

// Runs electron-updater's own install step on real files. Nothing is launched.
const installAppImage = (input: { readonly installed: string; readonly downloaded: string }) =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("APPIMAGE", input.installed)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const launched: Array<string> = [];
    const updater = Object.assign(Object.create(AppImageUpdater.prototype), {
      downloadedUpdateHelper: { file: input.downloaded },
      _logger: { warn: () => undefined },
      spawnLog: async (command: string) => void launched.push(command),
    }) as { doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean };
    const exit = yield* Effect.exit(
      Effect.sync(() => updater.doInstall({ isForceRunAfter: true })),
    );
    return { exit, launched };
  });

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe("ElectronUpdater download", () => {
  it.live("cancels the transfer and waits for its cleanup when the download is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<CancellationToken>();
      const cancelled = yield* Deferred.make<void>();
      let finishCleanup = () => {};
      const spy = vi.spyOn(autoUpdater, "downloadUpdate").mockImplementation((token) => {
        assert.isDefined(token);
        return new Promise((_, reject) => {
          token.once("cancel", () => {
            finishCleanup = () => reject(new Error("cancelled"));
            Deferred.doneUnsafe(cancelled, Effect.void);
          });
          Deferred.doneUnsafe(started, Effect.succeed(token));
        });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const download = yield* electronUpdater.downloadUpdate.pipe(Effect.forkChild);
      const token = yield* Deferred.await(started);
      const interruption = yield* Fiber.interrupt(download).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(cancelled).pipe(Effect.timeout("1 second"));
      assert.isTrue(token.cancelled);
      // A new download before the cleanup ends would join the cancelled one.
      assert.isUndefined(interruption.pollUnsafe());

      finishCleanup();
      yield* Fiber.join(interruption);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(download)));
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  it.live("reports a download that fails before it starts", () =>
    Effect.gen(function* () {
      const cause = new Error("no update info");
      const spy = vi.spyOn(autoUpdater, "downloadUpdate").mockImplementation(() => {
        throw cause;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
      const error = yield* electronUpdater.downloadUpdate.pipe(Effect.flip);
      assert.strictEqual(error.cause, cause);
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("APPIMAGE", appImagePath)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    const setUp = (installedName: string) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-replace-" });
        const installed = path.join(dir, installedName);
        yield* fileSystem.writeFileString(installed, "old AppImage");
        const cache = path.join(dir, "cache");
        yield* fileSystem.makeDirectory(cache);
        const downloaded = path.join(cache, "syy3code-x86_64.AppImage");
        return { fileSystem, path, dir, installed, downloaded };
      });

    const installedNames = ["syy3code-x86_64.AppImage", "syy3code-1.0.0.AppImage"];

    it.effect.each(installedNames)(
      "installs the download when the installed file is %s",
      (installedName) =>
        Effect.gen(function* () {
          const { fileSystem, path, dir, installed, downloaded } = yield* setUp(installedName);
          yield* fileSystem.writeFileString(downloaded, "new AppImage");
          const destination = path.join(dir, "syy3code-x86_64.AppImage");

          const { exit, launched } = yield* installAppImage({ installed, downloaded });

          assert.isTrue(Exit.isSuccess(exit));
          assert.strictEqual(yield* fileSystem.readFileString(destination), "new AppImage");
          assert.strictEqual((yield* fileSystem.stat(destination)).mode & 0o777, 0o755);
          assert.deepStrictEqual((yield* fileSystem.readDirectory(dir)).sort(), [
            "cache",
            "syy3code-x86_64.AppImage",
          ]);
          assert.isFalse(yield* fileSystem.exists(downloaded));
          assert.deepStrictEqual(launched, [destination]);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    // A download that can be neither linked nor copied stands in for a full or read-only disk.
    it.effect.each(installedNames)(
      "keeps %s when the new file cannot be put beside it",
      (installedName) =>
        Effect.gen(function* () {
          const { fileSystem, dir, installed, downloaded } = yield* setUp(installedName);

          const { exit, launched } = yield* installAppImage({ installed, downloaded });

          assert.isTrue(Exit.isFailure(exit));
          assert.strictEqual(yield* fileSystem.readFileString(installed), "old AppImage");
          assert.deepStrictEqual(
            (yield* fileSystem.readDirectory(dir)).sort(),
            ["cache", installedName].sort(),
          );
          assert.deepStrictEqual(launched, []);
        }).pipe(Effect.provide(NodeServices.layer)),
    );
    it.effect("copies the download when it cannot be hard linked", () =>
      Effect.gen(function* () {
        const { fileSystem, installed, downloaded } = yield* setUp("syy3code-x86_64.AppImage");
        yield* fileSystem.writeFileString(downloaded, "new AppImage");
        const linkSpy = yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(nodeFs, "linkSync").mockImplementation(() => {
              throw new Error("EXDEV: cross-device link not permitted");
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const { exit } = yield* installAppImage({ installed, downloaded });

        assert.isTrue(Exit.isSuccess(exit));
        assert.strictEqual(linkSpy.mock.calls.length, 1);
        assert.strictEqual(yield* fileSystem.readFileString(installed), "new AppImage");
        assert.strictEqual((yield* fileSystem.stat(installed)).mode & 0o777, 0o755);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("keeps the installed AppImage when the final rename fails", () =>
      Effect.gen(function* () {
        const { fileSystem, path, dir, installed, downloaded } =
          yield* setUp("syy3code-1.0.0.AppImage");
        yield* fileSystem.writeFileString(downloaded, "new AppImage");
        yield* fileSystem.makeDirectory(path.join(dir, "syy3code-x86_64.AppImage"));

        const { exit } = yield* installAppImage({ installed, downloaded });

        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual(yield* fileSystem.readFileString(installed), "old AppImage");
        assert.strictEqual(yield* fileSystem.readFileString(downloaded), "new AppImage");
        assert.isFalse(yield* fileSystem.exists(path.join(dir, ".syy3code-1.0.0.AppImage.update")));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);
