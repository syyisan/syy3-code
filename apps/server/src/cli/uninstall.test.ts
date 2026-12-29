// @effect-diagnostics nodeBuiltinImport:off - The test observes a real cleanup-shell spawn failure.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  APPIMAGE_URL_HANDLER_COMMENT,
  LAUNCHER_ENTRY_FILE,
  signLauncherEntry,
} from "@t3tools/shared/linuxDesktopFiles";
import * as NetService from "@t3tools/shared/Net";
import {
  APP_CLI_COMMAND,
  APP_CLI_SHIM_MARKER,
  APP_HOME_DIR_NAME,
  APP_ID,
  APP_NAME,
  APP_PROFILE_NAME,
  APP_SERVICE_NAME,
} from "@t3tools/shared/appIdentity";
import { afterEach, expect, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import {
  collectCompleteRemovalCandidates,
  findOwnedLauncher,
  findRecordedLaunchers,
  isSafeHomeDir,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

it.live(
  "runs the Windows cleanup from System32 and reports failure when its shell cannot start",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-shell-" });
      const runtimeDir = path.join(baseDir, "runtime");
      const executable = path.join(runtimeDir, "versions", "0.1.0", "t3.exe");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "");
      const launcher = path.join(baseDir, "bin", `${APP_CLI_COMMAND}.cmd`);
      yield* fs.makeDirectory(path.dirname(launcher));
      yield* fs.writeFileString(launcher, `@echo off\r\n"${executable}" %*\r\n`);
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: false,
              installed: false,
              current: false,
              unitPath: "",
              logPath: "",
            }),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.die("unexpected uninstall"),
          }),
        ),
      );
      const actual = yield* Effect.promise(() =>
        vi.importActual<typeof import("node:child_process")>("node:child_process"),
      );
      const spawn = actual.spawn;
      const spawned: Array<Parameters<typeof spawn>> = [];
      const failedSpawn = new Promise<Error>((resolve) => {
        vi.spyOn(NodeChildProcess, "spawn").mockImplementation((...args) => {
          spawned.push(args);
          const child = spawn(...args);
          // Observe the real spawn error without letting it terminate the test runner.
          child.once("error", resolve);
          return child;
        });
      });
      const result = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.result,
        Effect.provideService(HostProcess.Environment, {
          ComSpec: path.join(baseDir, "missing-cmd.exe"),
          SystemRoot: String.raw`C:\Windows`,
          PATH: path.dirname(launcher),
        }),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.HomeDirectory, path.join(path.dirname(baseDir), "home")),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      yield* Effect.promise(() => failedSpawn);
      expect(result._tag, "an unavailable cleanup shell must fail uninstall").toBe("Failure");
      const [, args, options] = spawned[0]!;
      expect(args.at(-1)).toBe(
        '"start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%T3_UNINSTALL_RUNTIME%" & del /f /q "%T3_UNINSTALL_LAUNCHER_0%""',
      );
      expect(
        yield* fs.exists(launcher),
        "cmd.exe still reads the running launcher after the CLI exits",
      ).toBe(true);
      expect(options).toMatchObject({
        cwd: String.raw`C:\Windows\System32`,
        env: {
          T3_UNINSTALL_CONHOST: String.raw`C:\Windows\System32\conhost.exe`,
          T3_UNINSTALL_PING: String.raw`C:\Windows\System32\ping.exe`,
          T3_UNINSTALL_RUNTIME: runtimeDir,
          T3_UNINSTALL_LAUNCHER_0: launcher,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer))),
);

// oxlint-disable-next-line t3code/no-global-process-runtime -- chosen when the tests are defined
const windowsHost = process.platform === "win32";

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("t3 uninstall command", (it) => {
  it.effect.each([
    {
      label: "names another home's service it leaves installed",
      installedBaseDir: "/home/me/.t3",
      otherFromRead: 1,
      removed: [],
      output: "--base-dir '/home/me/.t3'",
    },
    {
      label: "leaves a service that serves another home by the time it is removed",
      installedBaseDir: "/home/me/.t3",
      otherFromRead: 2,
      removed: [],
      output: "Left the background service: it now serves another syy3code home.",
    },
    {
      // A unit that names no home T3 Code can read, such as a quoted Environment= line.
      label: "names a service whose home it cannot read instead of saying nothing is installed",
      installedBaseDir: undefined,
      otherFromRead: Infinity,
      removed: [],
      output:
        "A syy3code service definition was found, but its data folder could not be determined, so it was not removed. Check /home/me/.config/systemd/user/t3code.service.",
    },
  ])("$label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
      const uninstalls: Array<true> = [];
      let reads = 0;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.sync(() => ({
              supported: true,
              installed: true,
              current: true,
              ...(input.installedBaseDir === undefined
                ? {}
                : { installedBaseDir: input.installedBaseDir }),
              ...(++reads >= input.otherFromRead ? { otherBaseDir: "/home/me/.t3" } : {}),
              unitPath: "/home/me/.config/systemd/user/t3code.service",
              logPath: "/home/me/.t3/userdata/logs/boot-service.log",
            })),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.sync(() => {
              uninstalls.push(true);
              return true;
            }),
          }),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.HomeDirectory, "/home/me-isolated"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepStrictEqual(uninstalls, input.removed);
      assert.include(output, input.output);
    }),
  );

  describe.skipIf(windowsHost)("with POSIX launchers", () => {
    it.effect.each([{ database: true }, { database: false }])(
      "removes a pre-recording install's command and leaves other data alone (database: $database)",
      ({ database }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-cli-test-" });
          const baseDir = path.join(home, APP_HOME_DIR_NAME);
          const entry = (root: string, version: string) =>
            path.join(root, "runtime/versions", version, "t3");
          const installed = entry(baseDir, "0.1.0");
          const otherHome = entry(path.join(home, "other-home"), "0.1.0");
          for (const executable of [installed, entry(baseDir, packageJson.version), otherHome]) {
            yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
            yield* fs.writeFileString(executable, "", { mode: 0o755 });
          }
          const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
          if (database) {
            yield* fs.makeDirectory(path.dirname(databasePath));
            yield* fs.writeFileString(databasePath, "sqlite");
          }
          const binDir = path.join(home, ".local/bin");
          const otherBinDir = path.join(home, "other-bin");
          const launcher = path.join(binDir, APP_CLI_COMMAND);
          yield* fs.makeDirectory(binDir, { recursive: true });
          yield* fs.makeDirectory(otherBinDir);
          yield* fs.symlink(installed, launcher);
          // Another home's command, and upstream's command name, are not this install's.
          const otherLauncher = path.join(otherBinDir, APP_CLI_COMMAND);
          const upstreamLauncher = path.join(binDir, "t3");
          yield* fs.symlink(otherHome, otherLauncher);
          yield* fs.symlink(installed, upstreamLauncher);
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: false,
                  current: false,
                  unitPath: path.join(home, `${APP_SERVICE_NAME}.service`),
                  logPath: path.join(home, "boot-service.log"),
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("unexpected restart"),
                install: () => Effect.die("unexpected install"),
                uninstall: Effect.die("unexpected service removal"),
              }),
            ),
          );

          yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--yes",
          ]).pipe(
            Effect.provideService(HostProcess.Environment, { PATH: `${binDir}:${otherBinDir}` }),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.IsExecutable, true),
            Effect.provideService(HostProcess.InvokedAs, entry(baseDir, packageJson.version)),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime")));
          assert.isFalse(yield* fs.readLink(launcher).pipe(Effect.isSuccess));
          assert.equal(yield* fs.readLink(otherLauncher), otherHome);
          assert.equal(yield* fs.readLink(upstreamLauncher), installed);
          assert.isTrue(yield* fs.exists(otherHome));
          if (database) assert.equal(yield* fs.readFileString(databasePath), "sqlite");
          else assert.isFalse(yield* fs.exists(path.dirname(databasePath)));
        }),
    );
  });

  it.effect(
    "removes baseDir, userdata, caches, app data, and desktop CLI shim with --all --yes without touching T3/M3 paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-all-home-" });
        const baseDir = path.join(homeDir, APP_HOME_DIR_NAME);
        const userdataFile = path.join(baseDir, "userdata", "statev2.sqlite");
        const cacheFile = path.join(homeDir, ".cache", APP_NAME, "cache.bin");
        const configFile = path.join(homeDir, ".config", APP_PROFILE_NAME, "Preferences");
        const desktopShim = path.join(homeDir, ".local", "bin", APP_CLI_COMMAND);
        const upstreamHomeFile = path.join(homeDir, ".t3", "userdata", "statev2.sqlite");
        const upstreamM3File = path.join(homeDir, ".m3", "userdata", "statev2.sqlite");
        const upstreamShim = path.join(homeDir, ".local", "bin", "t3");
        const upstreamCacheFile = path.join(homeDir, ".cache", "m3code", "cache.bin");
        const upstreamProfileFile = path.join(homeDir, ".config", "t3code-v2", "Preferences");
        const gnomeExtensionFile = path.join(
          homeDir,
          ".local",
          "share",
          "gnome-shell",
          "extensions",
          "snap-shot@t3.codes",
          "extension.js",
        );
        const unrelatedFile = path.join(homeDir, "keep-me.txt");
        const projectFile = path.join(baseDir, "projects", "my-app", "README.md");
        const secondProjectFile = path.join(baseDir, "projects", "my-site", "README.md");
        const scratchFile = path.join(baseDir, "scratch", "2026-09-25-notes-a1b2", "notes.md");
        const worktreeFile = path.join(baseDir, "worktrees", "repo", "feature", "draft.ts");
        const workFiles = [projectFile, secondProjectFile, scratchFile, worktreeFile];

        for (const file of [
          userdataFile,
          cacheFile,
          configFile,
          desktopShim,
          upstreamHomeFile,
          upstreamM3File,
          upstreamShim,
          upstreamCacheFile,
          upstreamProfileFile,
          gnomeExtensionFile,
          unrelatedFile,
          ...workFiles,
        ]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        }
        yield* fs.writeFileString(userdataFile, "sqlite");
        yield* fs.writeFileString(cacheFile, "cache");
        yield* fs.writeFileString(configFile, "{}");
        yield* fs.writeFileString(desktopShim, `#!/bin/sh\n# ${APP_CLI_SHIM_MARKER}\n`);
        yield* fs.writeFileString(upstreamHomeFile, "t3 sqlite");
        yield* fs.writeFileString(upstreamM3File, "m3 sqlite");
        yield* fs.writeFileString(
          upstreamShim,
          "#!/bin/sh\n# Written by syy3code: runs the desktop app's bundled t3 CLI.\n",
        );
        yield* fs.writeFileString(upstreamCacheFile, "m3 cache");
        yield* fs.writeFileString(upstreamProfileFile, "{}");
        yield* fs.writeFileString(gnomeExtensionFile, "shared extension");
        yield* fs.writeFileString(unrelatedFile, "untouched");
        for (const file of workFiles) yield* fs.writeFileString(file, "work");

        const uninstalls: Array<true> = [];
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: true,
                installedBaseDir: baseDir,
                unitPath: path.join(homeDir, ".config/systemd/user", `${APP_SERVICE_NAME}.service`),
                logPath: path.join(baseDir, "userdata/logs/boot-service.log"),
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.sync(() => {
                uninstalls.push(true);
                return true;
              }),
            }),
          ),
        );

        const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--all",
          "--yes",
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );

        assert.deepStrictEqual(uninstalls, [true]);
        assert.isFalse(yield* fs.exists(baseDir));
        assert.isFalse(yield* fs.exists(path.join(homeDir, ".cache", APP_NAME)));
        assert.isFalse(yield* fs.exists(path.join(homeDir, ".config", APP_PROFILE_NAME)));
        assert.isFalse(yield* fs.exists(desktopShim));
        assert.isTrue(yield* fs.exists(upstreamHomeFile));
        assert.isTrue(yield* fs.exists(upstreamM3File));
        assert.isTrue(yield* fs.exists(upstreamShim));
        assert.isTrue(yield* fs.exists(upstreamCacheFile));
        assert.isTrue(yield* fs.exists(upstreamProfileFile));
        assert.isTrue(yield* fs.exists(gnomeExtensionFile));
        assert.isTrue(yield* fs.exists(unrelatedFile));
        assert.include(output, `2 project folder(s) created in ${APP_NAME}`);
        assert.include(output, path.join(baseDir, "projects"));
        assert.include(output, "1 folder(s) of threads without a project");
        assert.include(output, path.join(baseDir, "scratch"));
        assert.include(output, "worktrees and their uncommitted changes");
        assert.include(output, path.join(baseDir, "worktrees"));
        assert.include(output, "This cannot be undone.");
        assert.include(output, `${APP_NAME} has been completely uninstalled.`);
      }),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("on Linux", () => {
    it.effect.each([
      { entry: "opens the AppImage of the removed command", target: "shim", edited: false },
      { entry: "opens the AppImage that opens links", target: "handler", edited: false },
      { entry: "opens an AppImage that is gone", target: "gone", edited: false },
      { entry: "opens another AppImage", target: "other", edited: false, kept: true },
      { entry: "was edited by hand", target: "shim", edited: true, kept: true },
    ])("--all clears the Linux app list and link handlers: the entry $entry", (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-launcher-" }),
        );
        const write = Effect.fn(function* (file: string, contents: string) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, contents);
          return file;
        });
        const appImage = (name: string) => path.join(homeDir, "It's here", `${name}.AppImage`);
        for (const name of ["shim", "handler", "other"]) yield* write(appImage(name), "app");
        const script = (comment: string, name: string) =>
          `#!/bin/sh\n${comment}\napp='${appImage(name).replaceAll("'", `'"'"'`)}'\n`;
        yield* write(
          path.join(homeDir, ".local/bin", APP_CLI_COMMAND),
          script(`# ${APP_CLI_SHIM_MARKER}`, "shim"),
        );
        const data = path.join(homeDir, ".local/share");
        const handlers = path.join(data, APP_ID);
        yield* write(
          path.join(handlers, "open-url"),
          script(APPIMAGE_URL_HANDLER_COMMENT, "handler"),
        );
        yield* fs.symlink("/opt/gone/syy3code", path.join(handlers, "t3code"));
        const devHandlers = path.join(data, `${APP_ID}.dev`);
        const notOurs = yield* write(path.join(devHandlers, "open-url"), "#!/bin/sh\necho mine\n");
        const entry = yield* write(
          path.join(data, "applications", LAUNCHER_ENTRY_FILE),
          signLauncherEntry(`[Desktop Entry]\nTryExec=${appImage(scenario.target)}\n`).replace(
            "[Desktop Entry]\n",
            scenario.edited ? "[Desktop Entry]\nName=Mine\n" : "[Desktop Entry]\n",
          ),
        );
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.mock(BootService.BootService)({
            status: Effect.succeed({
              supported: false,
              installed: false,
              current: false,
              unitPath: "",
              logPath: "",
            }),
          }),
        );

        const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          path.join(homeDir, APP_HOME_DIR_NAME),
          "--all",
          "--yes",
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );

        assert.strictEqual(yield* fs.exists(entry), scenario.kept === true);
        assert.strictEqual(
          output.includes(`Left ${entry}: it opens ${appImage("other")}.`),
          scenario.target === "other",
        );
        assert.isFalse(yield* fs.exists(handlers));
        assert.isTrue(yield* fs.exists(notOurs));
        for (const name of ["shim", "handler", "other"]) {
          assert.isTrue(yield* fs.exists(appImage(name)));
        }
      }),
    );
  });

  for (const { scope, flags, pruned } of [
    { scope: "the program", flags: [], pruned: false },
    { scope: "everything", flags: ["--all"], pruned: false },
    { scope: "the program, its version already gone,", flags: [], pruned: true },
  ]) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `removes ${scope} with aliases of its launcher, and nothing of a T3 Code install beside it`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homeDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-alias-" }),
          );
          const write = Effect.fn(function* (file: string, contents: string) {
            yield* fs.makeDirectory(path.dirname(file), { recursive: true });
            yield* fs.writeFileString(file, contents);
            return file;
          });
          const link = Effect.fn(function* (target: string, file: string) {
            yield* fs.makeDirectory(path.dirname(file), { recursive: true });
            yield* fs.symlink(target, file);
            return file;
          });
          const baseDir = path.join(homeDir, APP_HOME_DIR_NAME);
          const installed = yield* write(path.join(baseDir, "runtime/versions/1.0.0/t3"), "");
          const launcher = yield* link(
            installed,
            path.join(homeDir, ".local/bin", APP_CLI_COMMAND),
          );
          const alias = yield* link(launcher, path.join(homeDir, "alias-bin", APP_CLI_COMMAND));

          const otherRuntime = yield* write(
            path.join(homeDir, ".t3/runtime/versions/1.0.0/t3"),
            "other runtime",
          );
          if (pruned) {
            yield* fs.remove(installed);
            yield* fs.remove(otherRuntime);
          }
          const otherData = yield* write(path.join(homeDir, ".t3/userdata/statev2.sqlite"), "data");
          const otherLauncher = yield* link(otherRuntime, path.join(homeDir, "other-bin/t3"));
          // A name of ours for their launcher is not ours to delete, even when our record lists it.
          const otherAlias = yield* link(
            otherLauncher,
            path.join(homeDir, "other-bin", APP_CLI_COMMAND),
          );
          yield* write(
            path.join(baseDir, "runtime/launchers"),
            [launcher, otherLauncher, otherAlias, ""].join("\n"),
          );
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: false,
                  installed: false,
                  current: false,
                  unitPath: "",
                  logPath: "",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("unexpected restart"),
                install: () => Effect.die("unexpected install"),
                uninstall: Effect.die("unexpected uninstall"),
              }),
            ),
          );

          yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--yes",
            ...flags,
          ]).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, {
              PATH: ["alias-bin", ".local/bin", "other-bin"]
                .map((directory) => path.join(homeDir, directory))
                .join(":"),
            }),
            Effect.provideService(HostProcess.IsExecutable, true),
            Effect.provideService(HostProcess.InvokedAs, alias),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime")));
          for (const removed of [launcher, alias]) {
            assert.isFalse(yield* fs.readLink(removed).pipe(Effect.isSuccess), removed);
          }
          assert.equal(yield* fs.readLink(otherLauncher), otherRuntime);
          assert.equal(yield* fs.readLink(otherAlias), otherLauncher);
          if (!pruned) assert.equal(yield* fs.readFileString(otherRuntime), "other runtime");
          assert.equal(yield* fs.readFileString(otherData), "data");
        }),
    );
  }

  it.effect(
    "collectCompleteRemovalCandidates excludes T3/M3 paths and shared homes across platforms",
    () =>
      Effect.gen(function* () {
        for (const platform of ["darwin", "linux", "win32"] as const) {
          const pathLayer = platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix;
          const homeDir = platform === "win32" ? "C:\\Users\\alice" : "/Users/alice";
          const localAppData = `${homeDir}\\AppData\\Local`;
          const candidates = yield* Effect.map(Path.Path, (path) =>
            collectCompleteRemovalCandidates({
              path,
              platform,
              homeDir,
              env: platform === "win32" ? { LOCALAPPDATA: localAppData } : {},
            }),
          ).pipe(Effect.provide(pathLayer));
          for (const candidate of candidates) {
            const lower = candidate.toLowerCase();
            for (const marker of [
              "m3 code",
              "m3code",
              "t3 code",
              "t3code",
              "t3tools",
              "snap-shot@t3.codes",
              ".t3",
              ".m3",
            ]) {
              assert.isFalse(
                lower.includes(marker),
                `unexpected upstream candidate on ${platform}: "${candidate}"`,
              );
            }
          }
        }
      }),
  );

  it.effect(
    "refuses --base-dir or T3CODE_HOME pointing at user home or inside .t3/.m3 without touching runtime or launchers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-refuse-" });
        const recordedLauncher = path.join(homeDir, "bin", APP_CLI_COMMAND);
        yield* fs.makeDirectory(path.dirname(recordedLauncher), { recursive: true });
        yield* fs.writeFileString(recordedLauncher, "#!/bin/sh\n");

        const seedTarget = Effect.fn(function* (baseDir: string) {
          const runtimeDir = path.join(baseDir, "runtime");
          const sentinelFile = path.join(runtimeDir, "keep-me");
          yield* fs.makeDirectory(runtimeDir, { recursive: true });
          yield* fs.writeFileString(sentinelFile, "keep");
          yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${recordedLauncher}\n`);
          return { runtimeDir, sentinelFile };
        });

        const t3Home = path.join(homeDir, ".t3");
        const m3Nested = path.join(homeDir, ".m3", "nested");
        const { sentinelFile: t3Sentinel } = yield* seedTarget(t3Home);
        const { sentinelFile: m3Sentinel } = yield* seedTarget(m3Nested);
        const homeRuntimeSentinel = path.join(homeDir, "runtime", "keep-me");
        yield* fs.makeDirectory(path.dirname(homeRuntimeSentinel), { recursive: true });
        yield* fs.writeFileString(homeRuntimeSentinel, "keep");
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.die("unexpected service status"),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.die("unexpected uninstall"),
            }),
          ),
        );

        const runWithTarget = (args: ReadonlyArray<string>, env: Record<string, string>) =>
          Command.runWith(uninstallCommand, { version: packageJson.version })(args).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(HostProcess.IsExecutable, false),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
            Effect.flip,
          );

        const t3Err = yield* runWithTarget(["--base-dir", t3Home, "--yes"], {});
        assert.include(t3Err.message, "Refusing to uninstall");
        const homeErr = yield* runWithTarget(["--base-dir", homeDir, "--yes"], {});
        assert.include(homeErr.message, "Refusing to uninstall");
        const m3Err = yield* runWithTarget(["--yes"], { T3CODE_HOME: m3Nested });
        assert.include(m3Err.message, "Refusing to uninstall");

        assert.isTrue(yield* fs.exists(t3Sentinel));
        assert.isTrue(yield* fs.exists(m3Sentinel));
        assert.isTrue(yield* fs.exists(homeRuntimeSentinel));
        assert.isTrue(yield* fs.exists(recordedLauncher));
      }),
  );

  it.effect(
    "isSafeHomeDir rejects case and trailing-separator Windows variants and paths inside .t3/.m3",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const winHome = "C:\\Users\\Alice";
        for (const unsafe of [
          winHome,
          `${winHome}\\`,
          "c:\\users\\alice\\.T3\\",
          "c:\\users\\alice\\.t3\\userdata\\",
          "C:\\Users\\Alice\\.M3\\sub",
        ]) {
          assert.isFalse(
            isSafeHomeDir({
              path,
              candidate: unsafe,
              homeDir: winHome,
              platform: "win32",
            }),
            `expected ${unsafe} to be rejected`,
          );
        }
        assert.isFalse(
          isSafeHomeDir({
            path,
            candidate: "C:\\Users\\Alice\\alias-syy3",
            homeDir: winHome,
            realPath: "c:\\users\\alice\\.T3\\nested\\",
            platform: "win32",
          }),
        );
        assert.isTrue(
          isSafeHomeDir({
            path,
            candidate: `c:\\users\\alice\\${APP_HOME_DIR_NAME}\\`,
            homeDir: winHome,
            platform: "win32",
          }),
        );
      }).pipe(Effect.provide(NodePath.layerWin32)),
  );
});

it.layer(NodeServices.layer)("t3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/t3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/t3");
      const copy = path.join(root, "copy/t3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/t3");
      const theirs = path.join(root, "other/bin/t3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(yield* findOwnedLauncher({ launchedAs: ours, versionsDir }), ours);
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, APP_CLI_COMMAND);
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      // A Windows host looks for t3.cmd on PATH instead, covered below.
      if (!windowsHost) {
        assert.equal(
          yield* findOwnedLauncher({ launchedAs: exe, versionsDir }).pipe(
            Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
          ),
          script,
        );
      }
      const editedScript = path.join(scriptDir, "t3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, `${APP_CLI_COMMAND}.cmd`);
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/t3-alias");
      const pruned = path.join(root, "bin/t3-pruned");
      const scriptThroughAlias = path.join(scriptDir, "t3-alias");
      const prunedScript = path.join(scriptDir, "t3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/t3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/t3"), pruned);
      yield* fs.writeFileString(
        scriptThroughAlias,
        posixLauncherScript(path.join(root, "alias/runtime/versions/1.0.0/t3")),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        prunedScript,
        posixLauncherScript(path.join(versionsDir, "0.9.0/t3")),
        { mode: 0o755 },
      );
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/t3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          scriptThroughAlias,
          prunedScript,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
          scriptThroughAlias,
          prunedScript,
        ]);
      }

      // On Windows only an unedited t3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/t3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      // A shim written through a junctioned home names the junction, not the real path.
      const cmdThroughAlias = path.join(root, "bin/t3-alias.cmd");
      const aliasExe = path.join(root, "alias/runtime/versions/1.0.0/t3");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(cmdThroughAlias, `@echo off\r\n"${aliasExe}" %*`);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        `${cmd}\r\n${edited}\r\n${cmdThroughAlias}\r\n`,
      );
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd, cmdThroughAlias],
      );
      assert.equal(
        yield* fs
          .writeFileString(shim, `@echo off\r\n"${aliasExe}" %*`)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: aliasExe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          ),
        shim,
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "t3 uninstall has cmd.exe remove the runtime directory and launcher with System32 tools, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-" });
      const runtimeDir = path.join(root, "t3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "t3.exe"), "");

      // The directory `t3 uninstall` is run from holds its own `ping`, which must stay unused.
      const marker = path.join(root, "ping-ran.txt");
      yield* fs.writeFileString(path.join(root, "ping.cmd"), '@echo ran>"%~dp0ping-ran.txt"\r\n');
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd();
          process.chdir(root);
          return previous;
        }),
        (previous) => Effect.sync(() => process.chdir(previous)),
      );

      const launcher = path.join(root, "bin %COMSPEC% !COMSPEC! & more", `${APP_CLI_COMMAND}.cmd`);
      yield* fs.makeDirectory(path.dirname(launcher));
      yield* fs.writeFileString(launcher, "@echo off\r\n");

      const child = spawnWindowsRemoval(yield* HostProcess.Environment, {
        dir: runtimeDir,
        launchers: [launcher],
      });
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
      assert.isFalse(yield* fs.exists(launcher));
      assert.isFalse(yield* fs.exists(marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
