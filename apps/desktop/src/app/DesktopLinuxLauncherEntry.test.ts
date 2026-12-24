import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLinuxLauncherEntry from "./DesktopLinuxLauncherEntry.ts";

const APP_ID = "com.syyisan.syy3code";

/** One machine whose data folder, AppImages and mount all sit in a temporary folder. */
const makeMachine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "syy3-launcher-entry-" }),
  );
  const applications = path.join(root, "data", "applications");
  const mount = path.join(root, "mount");
  const executable = path.join(mount, "syy3code");
  yield* fs.makeDirectory(applications, { recursive: true });
  yield* fs.makeDirectory(mount);
  yield* fs.writeFileString(executable, "");
  const appImage = Effect.fnUntraced(function* (name: string) {
    const file = path.join(root, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "", { mode: 0o755 });
    return file;
  });
  const launch = (
    appImagePath: string | undefined,
    overrides: Partial<DesktopEnvironment.DesktopEnvironment["Service"]> = {},
    env: Record<string, string | undefined> = { APPDIR: mount },
  ) =>
    DesktopLinuxLauncherEntry.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        DesktopEnvironment.DesktopEnvironment.of({
          path,
          platform: "linux",
          isPackaged: true,
          displayName: "syy3code",
          linuxApplicationsDir: applications,
          linuxDesktopEntryName: `${APP_ID}.desktop`,
          appImagePath: Option.fromUndefinedOr(appImagePath),
          desktopLauncherPath: Option.none(),
          configuredT3Home: Option.none(),
          ...overrides,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      ),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.ExecutablePath, executable),
    );
  const entryPath = path.join(applications, DesktopLinuxLauncherEntry.LAUNCHER_ENTRY_FILE);
  return { fs, path, root, applications, entryPath, appImage, launch };
});

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

it.layer(NodeServices.layer)("DesktopLinuxLauncherEntry", (it) => {
  it.effect.skipIf(windowsHost)("adds the AppImage, reports it, and removes it again", () =>
    Effect.gen(function* () {
      const { fs, entryPath, appImage, launch, applications } = yield* makeMachine;
      const app = yield* appImage("Applications/syy3code-x86_64.AppImage");
      const launcher = yield* launch(app);
      const absent = {
        availability: "available",
        entryPath: null,
        opensOtherApp: null,
        otherEntryPath: null,
      };
      expect(yield* launcher.state).toEqual(absent);

      expect(yield* launcher.add).toEqual({ ...absent, entryPath });
      const keys = DesktopLinuxLauncherEntry.parseDesktopEntry(yield* fs.readFileString(entryPath));
      expect(Object.fromEntries(keys)).toMatchObject({
        Name: "syy3code",
        Exec: `"${app}"`,
        TryExec: app,
        Icon: APP_ID,
        StartupWMClass: APP_ID,
      });
      // The hidden URL handler entry stays the only one that opens links.
      expect(keys.has("MimeType")).toBe(false);
      expect(keys.has("NoDisplay")).toBe(false);
      expect(yield* fs.readDirectory(applications)).toEqual([
        DesktopLinuxLauncherEntry.LAUNCHER_ENTRY_FILE,
      ]);

      expect(yield* launcher.remove).toEqual(absent);
      expect(yield* fs.readDirectory(applications)).toEqual([]);
      expect(yield* launcher.remove).toEqual(absent);
    }),
  );

  it.effect.skipIf(windowsHost)("opens a path with spaces and special characters", () =>
    Effect.gen(function* () {
      const { fs, entryPath, appImage, launch } = yield* makeMachine;
      const app = yield* appImage('My "100%" $Apps\\new `x` 日本/syy3 code.AppImage');
      const launcher = yield* launch(app, {
        configuredT3Home: Option.some("/home/al ice/$HOME 50%"),
      });
      expect(yield* launcher.add).toMatchObject({ entryPath, opensOtherApp: null });
      const keys = DesktopLinuxLauncherEntry.parseDesktopEntry(yield* fs.readFileString(entryPath));
      const quoted = (value: string) =>
        `"${value.replace(/[\\`$"]/gu, (char) => `\\${char}`).replaceAll("%", "%%")}"`;
      expect(keys.get("Exec")).toBe(
        `env ${quoted("T3CODE_HOME=/home/al ice/$HOME 50%")} ${quoted(app)}`,
      );
      expect(keys.get("TryExec")).toBe(app);

      const unsupported = yield* launch(yield* appImage("a=b/syy3code.AppImage"));
      expect((yield* unsupported.add.pipe(Effect.flip)).message).toContain('"="');
    }),
  );

  it.effect.skipIf(windowsHost)("follows an AppImage that moved, and keeps its data folder", () =>
    Effect.gen(function* () {
      const { fs, path, root, entryPath, appImage, launch } = yield* makeMachine;
      const old = yield* appImage("Downloads/syy3code-1.2.1-x86_64.AppImage");
      const t3Home = path.join(root, "home");
      yield* (yield* launch(old, { configuredT3Home: Option.some(t3Home) })).add;
      const moved = path.join(root, "Applications", "syy3code-x86_64.AppImage");
      yield* fs.makeDirectory(path.dirname(moved));
      yield* fs.rename(old, moved);

      const launcher = yield* launch(moved, { displayName: "syy3code (Nightly)" });
      expect((yield* launcher.state).opensOtherApp).toBe(old);
      yield* launcher.refresh;
      expect(yield* launcher.state).toMatchObject({ entryPath, opensOtherApp: null });
      const content = yield* fs.readFileString(entryPath);
      expect(content).toContain(`TryExec=${moved}\n`);
      expect(content).toContain(`"T3CODE_HOME=${t3Home}"`);
      expect(content).toContain("Name=syy3code (Nightly)\n");
    }),
  );

  it.effect.skipIf(windowsHost)("leaves an entry for another existing copy until asked", () =>
    Effect.gen(function* () {
      const { fs, entryPath, appImage, launch } = yield* makeMachine;
      const kept = yield* appImage("Applications/syy3code.AppImage");
      yield* (yield* launch(kept)).add;
      const before = yield* fs.readFileString(entryPath);

      const tried = yield* appImage("Downloads/syy3code.AppImage");
      const launcher = yield* launch(tried);
      yield* launcher.refresh;
      expect(yield* fs.readFileString(entryPath)).toBe(before);
      expect(yield* launcher.state).toMatchObject({ entryPath, opensOtherApp: kept });
      expect(yield* launcher.add).toMatchObject({ entryPath, opensOtherApp: null });
      expect(yield* fs.readFileString(entryPath)).toContain(`TryExec=${tried}\n`);
    }),
  );

  it.effect.skipIf(windowsHost)("never overwrites or deletes an entry it did not write", () =>
    Effect.gen(function* () {
      const { fs, path, root, entryPath, appImage, launch } = yield* makeMachine;
      const app = yield* appImage("syy3code.AppImage");
      const launcher = yield* launch(app);
      yield* launcher.add;
      const written = yield* fs.readFileString(entryPath);
      const edited = written.replace("Name=syy3code\n", "Name=My editor\n");
      const linked = path.join(root, "dotfiles.desktop");
      yield* fs.writeFileString(linked, written);

      const cases = {
        edited: fs.writeFileString(entryPath, edited),
        unrelated: fs.writeFileString(entryPath, "[Desktop Entry]\nName=Other\nExec=other\n"),
        linked: fs.remove(entryPath).pipe(Effect.andThen(fs.symlink(linked, entryPath))),
        dangling: fs.remove(linked),
      };
      for (const [name, prepare] of Object.entries(cases)) {
        yield* prepare;
        const before = yield* fs.readFileString(entryPath).pipe(Effect.option);
        expect((yield* launcher.state).entryPath, name).toBeNull();
        yield* launcher.refresh;
        expect((yield* launcher.add.pipe(Effect.flip)).message, name).toContain(entryPath);
        expect((yield* launcher.remove.pipe(Effect.flip)).message, name).toContain(entryPath);
        expect(yield* fs.readFileString(entryPath).pipe(Effect.option), name).toEqual(before);
      }
      expect(yield* fs.readLink(entryPath)).toBe(linked);
    }),
  );

  it.effect.skipIf(windowsHost)("does not list the app twice beside another tool's entry", () =>
    Effect.gen(function* () {
      const { fs, path, applications, entryPath, appImage, launch } = yield* makeMachine;
      const app = yield* appImage("App Images/syy3code.AppImage");
      const launcher = yield* launch(app);
      const other = path.join(applications, "gearlever-syy3code.desktop");
      const listing = (...lines: ReadonlyArray<string>) =>
        ["[Desktop Entry]", "Type=Application", ...lines, ""].join("\n");
      for (const lists of [
        listing(`Exec=env DESKTOPINTEGRATION=1 "${app}" %U`),
        listing('Exec="/gone/syy3code.AppImage" %U', `StartupWMClass=${APP_ID}`),
      ]) {
        yield* fs.writeFileString(other, lists);
        expect(yield* launcher.state).toMatchObject({ entryPath: null, otherEntryPath: other });
        expect((yield* launcher.add.pipe(Effect.flip)).message).toContain(other);
      }
      for (const ignored of [
        listing(`Exec="${app}" %U`, "NoDisplay=true"),
        listing("Exec=other", "[Desktop Action new]", `Exec="${app}"`),
      ]) {
        yield* fs.writeFileString(other, ignored);
        expect((yield* launcher.state).otherEntryPath).toBeNull();
      }
      // The hidden URL handler entry carries no claim to the launcher.
      yield* fs.writeFileString(
        path.join(applications, `${APP_ID}.desktop`),
        listing(`Exec="${app}" %U`),
      );
      expect(yield* launcher.add).toMatchObject({ entryPath, otherEntryPath: null });
    }),
  );

  it.effect.skipIf(windowsHost)("says why when the folder cannot be written", () =>
    Effect.gen(function* () {
      const { fs, applications, entryPath, appImage, launch } = yield* makeMachine;
      const launcher = yield* launch(yield* appImage("syy3code.AppImage"));
      // A file in place of the folder fails for root too, unlike a read-only mode.
      yield* fs.remove(applications, { recursive: true });
      yield* fs.writeFileString(applications, "");
      expect((yield* launcher.add.pipe(Effect.flip)).message).toContain(entryPath);
      expect((yield* launcher.state).entryPath).toBeNull();
      yield* launcher.refresh;
    }),
  );

  it.effect.skipIf(windowsHost)("is offered only to an app running from its own AppImage", () =>
    Effect.gen(function* () {
      const { fs, applications, appImage, launch } = yield* makeMachine;
      const app = yield* appImage("syy3code.AppImage");
      const cases = {
        "without an AppImage": launch(undefined),
        "from a terminal in another AppImage": launch(app, {}, { APPDIR: "/tmp/.mount_other" }),
        "with only APPIMAGE inherited": launch(app, {}, {}),
        "from a distribution package": launch(app, {
          desktopLauncherPath: Option.some("/usr/bin/syy3code"),
        }),
        "from a checkout": launch(app, { isPackaged: false }),
      };
      for (const [name, start] of Object.entries(cases)) {
        const launcher = yield* start;
        expect((yield* launcher.state).availability, name).toBe("not-appimage");
        expect((yield* launcher.add.pipe(Effect.flip)).message, name).toContain("AppImage");
        yield* launcher.refresh;
      }
      for (const platform of ["win32", "darwin"] as const) {
        expect((yield* (yield* launch(app, { platform })).state).availability).toBe("not-linux");
      }
      expect(yield* fs.readDirectory(applications)).toEqual([]);
    }),
  );
});
