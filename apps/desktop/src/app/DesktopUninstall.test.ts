import {
  APP_HOME_DIR_NAME,
  APP_ID,
  APP_NAME,
  APP_PROFILE_NAME,
  APP_SERVICE_LAUNCHD_LABEL,
  APP_SERVICE_NAME,
} from "@t3tools/shared/appIdentity";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  APPIMAGE_URL_HANDLER_COMMENT,
  LAUNCHER_ENTRY_FILE,
  signLauncherEntry,
} from "@t3tools/shared/linuxDesktopFiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLinuxLauncherEntry from "./DesktopLinuxLauncherEntry.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import {
  collectDesktopUninstallCandidates,
  isSafeRemovalPath,
  make as makeDesktopUninstall,
  resolveMacAppBundlePath,
} from "./DesktopUninstall.ts";

const UPSTREAM_PATH_SEGMENTS = [
  "m3 code",
  "m3code",
  "t3 code",
  "t3code",
  "t3tools",
  "t3.codes",
  ".t3",
  ".m3",
];

const assertNoUpstreamPaths = (paths: ReadonlyArray<string>) => {
  for (const candidate of paths) {
    const lower = candidate.toLowerCase();
    for (const marker of UPSTREAM_PATH_SEGMENTS) {
      assert.isFalse(
        lower.includes(marker),
        `unexpected upstream path "${candidate}" matched "${marker}"`,
      );
    }
  }
};

it.layer(NodeServices.layer)("DesktopUninstall path resolution", (it) => {
  it.effect("resolves the enclosing macOS .app bundle from an executable path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolveMacAppBundlePath(
          path,
          `/Applications/${APP_NAME} (Beta).app/Contents/MacOS/${APP_NAME}`,
        ),
        `/Applications/${APP_NAME} (Beta).app`,
      );
      assert.isNull(resolveMacAppBundlePath(path, "/usr/local/bin/node"));
    }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect(
    "refuses to mark root, home, or shared OS container and upstream home directories as safe to remove",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/Users/alice";
        const appData = "/Users/alice/Library/Application Support";
        for (const unsafe of [
          "/",
          home,
          "/Applications",
          `${home}/Applications`,
          `${home}/Library`,
          appData,
          `${home}/Library/Caches`,
          `${home}/Library/Preferences`,
          `${home}/Library/LaunchAgents`,
          `${home}/.config`,
          `${home}/.cache`,
          `${home}/.t3`,
          `${home}/.t3/`,
          `${home}/.t3/userdata`,
          `${home}/.m3`,
          `${home}/.m3/runtime`,
        ]) {
          assert.isFalse(
            isSafeRemovalPath({
              path,
              candidate: unsafe,
              homeDirectory: home,
              appDataDirectory: appData,
            }),
            `expected ${unsafe} to be rejected`,
          );
        }
        assert.isTrue(
          isSafeRemovalPath({
            path,
            candidate: `${home}/${APP_HOME_DIR_NAME}`,
            homeDirectory: home,
            appDataDirectory: appData,
          }),
        );
        assert.isTrue(
          isSafeRemovalPath({
            path,
            candidate: `/Applications/${APP_NAME} (Beta).app`,
            homeDirectory: home,
            appDataDirectory: appData,
          }),
        );
      }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect(
    "rejects Windows case and trailing-separator variants of user home, AppData, and .t3/.m3 subtrees",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "C:\\Users\\Alice";
        const appData = "C:\\Users\\Alice\\AppData\\Roaming";
        for (const unsafe of [
          "c:\\",
          "c:\\users\\alice\\",
          "c:\\users\\alice\\appdata\\roaming\\",
          "c:\\users\\alice\\appdata\\local\\",
          "c:\\users\\alice\\.T3\\",
          "c:\\users\\alice\\.T3\\userdata\\",
          "C:\\USERS\\ALICE\\.M3",
          "c:\\users\\alice\\.m3\\runtime",
        ]) {
          assert.isFalse(
            isSafeRemovalPath({
              path,
              candidate: unsafe,
              homeDirectory: home,
              appDataDirectory: appData,
              platform: "win32",
            }),
            `expected ${unsafe} to be rejected on win32`,
          );
        }
        assert.isTrue(
          isSafeRemovalPath({
            path,
            candidate: `c:\\users\\alice\\${APP_HOME_DIR_NAME}\\`,
            homeDirectory: home,
            appDataDirectory: appData,
            platform: "win32",
          }),
        );
      }).pipe(Effect.provide(NodePath.layerWin32)),
  );

  it.effect(
    "collects macOS packaged bundle, baseDir, userData, caches, preferences, and launch agent without upstream paths",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/Users/alice";
        const appData = `${home}/Library/Application Support`;
        const result = collectDesktopUninstallCandidates({
          path,
          platform: "darwin",
          isPackaged: true,
          executablePath: `/Applications/${APP_NAME} (Beta).app/Contents/MacOS/${APP_NAME}`,
          homeDirectory: home,
          appDataDirectory: appData,
          baseDir: `${home}/${APP_HOME_DIR_NAME}`,
          userDataPath: `${appData}/${APP_PROFILE_NAME}`,
          linuxApplicationsDir: `${home}/.local/share/applications`,
          linuxDesktopEntryName: `${APP_ID}.desktop`,
          appImagePath: Option.none(),
          env: {},
        });

        assert.equal(result.appBundlePath, `/Applications/${APP_NAME} (Beta).app`);
        assert.include(result.paths, `/Applications/${APP_NAME} (Beta).app`);
        assert.include(result.paths, `${home}/${APP_HOME_DIR_NAME}`);
        assert.include(result.paths, `${appData}/${APP_PROFILE_NAME}`);
        assert.include(result.paths, `${home}/Library/Caches/${APP_ID}`);
        assert.include(result.paths, `${home}/Library/Preferences/${APP_ID}.plist`);
        assert.include(
          result.paths,
          `${home}/Library/Saved Application State/${APP_ID}.savedState`,
        );
        assert.include(
          result.paths,
          `${home}/Library/LaunchAgents/${APP_SERVICE_LAUNCHD_LABEL}.plist`,
        );
        assertNoUpstreamPaths(result.paths);
        assertNoUpstreamPaths(result.serviceUnitPaths);
      }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect("never includes an app bundle in development mode", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = "/Users/alice";
      const appData = `${home}/Library/Application Support`;
      const result = collectDesktopUninstallCandidates({
        path,
        platform: "darwin",
        isPackaged: false,
        executablePath: `/repo/apps/desktop/.electron-runtime/${APP_NAME} (Dev).app/Contents/MacOS/Electron`,
        homeDirectory: home,
        appDataDirectory: appData,
        baseDir: `${home}/${APP_HOME_DIR_NAME}`,
        userDataPath: `${appData}/syy3code-dev`,
        linuxApplicationsDir: `${home}/.local/share/applications`,
        linuxDesktopEntryName: `${APP_ID}.desktop`,
        appImagePath: Option.none(),
        env: {},
      });

      assert.isNull(result.appBundlePath);
      assert.notInclude(result.paths, `/repo/apps/desktop/.electron-runtime/${APP_NAME} (Dev).app`);
    }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect(
    "collects Linux AppImage, caches, desktop entries, and systemd unit without GNOME extension or upstream paths",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/home/alice";
        const appData = `${home}/.config`;
        const result = collectDesktopUninstallCandidates({
          path,
          platform: "linux",
          isPackaged: true,
          executablePath: `/tmp/.mount_${APP_NAME}/${APP_NAME}`,
          homeDirectory: home,
          appDataDirectory: appData,
          baseDir: `${home}/${APP_HOME_DIR_NAME}`,
          userDataPath: `${appData}/${APP_PROFILE_NAME}`,
          linuxApplicationsDir: `${home}/.local/share/applications`,
          linuxDesktopEntryName: `${APP_ID}.desktop`,
          appImagePath: Option.some(`${home}/Applications/${APP_NAME}.AppImage`),
          env: {},
        });

        assert.equal(result.appBundlePath, `${home}/Applications/${APP_NAME}.AppImage`);
        assert.include(result.paths, `${home}/Applications/${APP_NAME}.AppImage`);
        assert.include(result.paths, `${home}/${APP_HOME_DIR_NAME}`);
        assert.include(result.paths, `${home}/.cache/${APP_NAME}`);
        assert.include(result.paths, `${home}/.config/systemd/user/${APP_SERVICE_NAME}.service`);
        assert.include(result.paths, `${home}/.local/share/applications/${APP_ID}.desktop`);
        assert.notInclude(
          result.paths,
          `${home}/.local/share/gnome-shell/extensions/snap-shot@t3.codes`,
        );
        assertNoUpstreamPaths(result.paths);
        assertNoUpstreamPaths(result.serviceUnitPaths);
      }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect("collects Windows install paths derived from appIdentity without upstream paths", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = "C:/Users/alice";
      const appData = `${home}/AppData/Roaming`;
      const localAppData = `${home}/AppData/Local`;
      const installDir = `${localAppData}/Programs/${APP_NAME}`;
      const result = collectDesktopUninstallCandidates({
        path,
        platform: "win32",
        isPackaged: true,
        executablePath: `${installDir}/${APP_NAME}.exe`,
        homeDirectory: home,
        appDataDirectory: appData,
        baseDir: `${home}/${APP_HOME_DIR_NAME}`,
        userDataPath: `${appData}/${APP_PROFILE_NAME}`,
        linuxApplicationsDir: `${home}/.local/share/applications`,
        linuxDesktopEntryName: `${APP_ID}.desktop`,
        appImagePath: Option.none(),
        env: { LOCALAPPDATA: localAppData },
      });

      assert.equal(result.appBundlePath, path.resolve(installDir));
      assert.include(result.paths, path.resolve(installDir));
      assert.include(result.paths, path.resolve(`${localAppData}/${APP_NAME}`));
      assert.include(result.paths, path.resolve(`${localAppData}/${APP_NAME}-updater`));
      assertNoUpstreamPaths(result.paths);
    }).pipe(Effect.provide(NodePath.layerWin32)),
  );

  it.effect("silently filters out unsafe baseDir equal to homeDirectory or upstream homes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-safe-" });
      for (const unsafeBaseDir of [home, path.join(home, ".t3"), path.join(home, ".m3")]) {
        const result = collectDesktopUninstallCandidates({
          path,
          platform: "linux",
          isPackaged: false,
          executablePath: "/usr/bin/node",
          homeDirectory: home,
          appDataDirectory: path.join(home, ".config"),
          baseDir: unsafeBaseDir,
          userDataPath: path.join(home, ".config", APP_PROFILE_NAME),
          linuxApplicationsDir: path.join(home, ".local", "share", "applications"),
          linuxDesktopEntryName: `${APP_ID}.desktop`,
          appImagePath: Option.none(),
          env: {},
        });
        assert.notInclude(result.paths, path.resolve(unsafeBaseDir));
      }
    }),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("on Linux", () => {
    it.effect.each([
      { handlers: "that open this AppImage", app: "this.AppImage", removed: true },
      { handlers: "whose AppImage is gone", app: "gone.AppImage", removed: true },
      { handlers: "that open another AppImage", app: "other.AppImage", removed: false },
      { handlers: "whose AppImage it may not look for", app: "locked/x.AppImage", removed: false },
    ])("plans to remove the link handlers $handlers", ({ app, removed }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "syy3-uninstall-handlers-" }),
        );
        for (const name of ["this.AppImage", "other.AppImage"]) {
          yield* fs.writeFileString(path.join(home, name), "app");
        }
        const locked = path.join(home, "locked");
        yield* fs.makeDirectory(locked);
        yield* fs.writeFileString(path.join(locked, "x.AppImage"), "app");
        yield* Effect.acquireRelease(fs.chmod(locked, 0), () =>
          fs.chmod(locked, 0o700).pipe(Effect.orDie),
        );
        const data = path.join(home, ".local", "share");
        const applications = path.join(data, "applications");
        const handlers = path.join(data, APP_ID);
        yield* fs.makeDirectory(applications, { recursive: true });
        yield* fs.makeDirectory(handlers);
        yield* fs.writeFileString(
          path.join(handlers, "open-url"),
          `#!/bin/sh\n${APPIMAGE_URL_HANDLER_COMMENT}\napp='${path.join(home, app)}'\n`,
        );
        const entry = path.join(applications, LAUNCHER_ENTRY_FILE);
        yield* fs.writeFileString(
          entry,
          signLauncherEntry(`[Desktop Entry]\nTryExec=${path.join(home, app)}\n`),
        );
        const mount = path.join(home, "mount");
        yield* fs.makeDirectory(mount);
        const executable = path.join(mount, APP_NAME);
        yield* fs.writeFileString(executable, "");
        const environment = Layer.succeed(
          DesktopEnvironment.DesktopEnvironment,
          DesktopEnvironment.DesktopEnvironment.of({
            path,
            platform: "linux",
            isPackaged: true,
            homeDirectory: home,
            appDataDirectory: path.join(home, ".config"),
            baseDir: path.join(home, APP_HOME_DIR_NAME),
            linuxApplicationsDir: applications,
            linuxDesktopEntryName: `${APP_ID}.desktop`,
            appImagePath: Option.some(path.join(home, "this.AppImage")),
            desktopLauncherPath: Option.none(),
            configuredT3Home: Option.none(),
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        );
        const host = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, { APPDIR: mount }),
          Layer.succeed(HostProcess.ExecutablePath, executable),
        );

        const uninstall = yield* makeDesktopUninstall.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(DesktopAppIdentity.DesktopAppIdentity)({
                resolveUserDataPath: Effect.succeed(path.join(home, ".config", APP_PROFILE_NAME)),
              }),
              Layer.mock(DesktopCliCommand.DesktopCliCommand)({
                state: Effect.succeed({ installedPath: null } as never),
              }),
              Layer.mock(DesktopBackendPool.DesktopBackendPool)({}),
              Layer.mock(DesktopShutdown.DesktopShutdown)({}),
              Layer.mock(ElectronApp.ElectronApp)({}),
              DesktopLinuxLauncherEntry.layer,
            ).pipe(Layer.provideMerge(environment), Layer.provideMerge(host)),
          ),
        );
        const { paths } = yield* uninstall.getPlan;

        assert.strictEqual(paths.includes(handlers), removed);
        assert.isFalse(paths.includes(path.join(handlers, "open-url")));
        assert.strictEqual(paths.includes(entry), app === "this.AppImage");
      }),
    );
  });
});
