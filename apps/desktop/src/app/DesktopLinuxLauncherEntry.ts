import type { DesktopLauncherEntryState } from "@t3tools/contracts";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  LAUNCHER_ENTRY_FILE,
  LAUNCHER_HOME_KEY,
  parseDesktopEntry,
  readOwnLauncherEntry,
  signLauncherEntry,
} from "@t3tools/shared/linuxDesktopFiles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  escapeDesktopEntryExecArgument,
  escapeDesktopEntryString,
} from "./DesktopLinuxUrlHandler.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-linux-launcher-entry");

export class DesktopLinuxLauncherEntryError extends Schema.TaggedError<DesktopLinuxLauncherEntryError>()(
  "DesktopLinuxLauncherEntryError",
  { message: Schema.String },
) {}

export class DesktopLinuxLauncherEntry extends Context.Service<
  DesktopLinuxLauncherEntry,
  {
    readonly state: Effect.Effect<DesktopLauncherEntryState>;
    /** Adds this AppImage to the app launcher, or points our entry at it. */
    readonly add: Effect.Effect<DesktopLauncherEntryState, DesktopLinuxLauncherEntryError>;
    readonly remove: Effect.Effect<DesktopLauncherEntryState, DesktopLinuxLauncherEntryError>;
    /** Follows an AppImage that was moved, renamed or updated since the entry was written. */
    readonly refresh: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopLinuxLauncherEntry") {}

const execArguments = (exec: string): ReadonlyArray<string> =>
  [...exec.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/gsu)].map((match) =>
    (match[1]?.replace(/\\([\\`$"])/gu, "$1") ?? match[2]!).replaceAll("%%", "%"),
  );

/** The entry without its signature line. `TryExec` hides it once the AppImage is gone. */
function renderLauncherEntry(input: {
  readonly displayName: string;
  readonly appImagePath: string;
  readonly t3Home: Option.Option<string>;
  readonly icon: string;
  readonly windowClass: string;
}): string {
  const app = escapeDesktopEntryExecArgument(input.appImagePath);
  const home = Option.getOrUndefined(input.t3Home);
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${escapeDesktopEntryString(input.displayName)}`,
    "Comment=Desktop GUI for coding agents",
    `Exec=${home === undefined ? app : `env ${escapeDesktopEntryExecArgument(`T3CODE_HOME=${home}`)} ${app}`}`,
    `TryExec=${escapeDesktopEntryString(input.appImagePath)}`,
    `Icon=${escapeDesktopEntryString(input.icon)}`,
    "Terminal=false",
    "Categories=Development;",
    `StartupWMClass=${input.windowClass}`,
    ...(home === undefined ? [] : [`${LAUNCHER_HOME_KEY}=${escapeDesktopEntryString(home)}`]),
    "",
  ].join("\n");
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const executablePath = yield* HostProcess.ExecutablePath;
  const { path } = environment;
  const applicationsDir = environment.linuxApplicationsDir;
  const entryPath = path.join(applicationsDir, LAUNCHER_ENTRY_FILE);
  const windowClass = environment.linuxDesktopEntryName.replace(/\.desktop$/u, "");
  const lock = yield* Semaphore.make(1);

  const fail = (message: string) => new DesktopLinuxLauncherEntryError({ message });
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  const realPath = (target: string) => fs.realPath(target).pipe(Effect.orElseSucceed(() => target));

  // A terminal inside another AppImage passes that app's APPIMAGE on, so check that this process
  // runs from the mount the variable belongs to.
  const appDir = env.APPDIR?.trim();
  const appImagePath =
    environment.platform === "linux" &&
    environment.isPackaged &&
    Option.isNone(environment.desktopLauncherPath) &&
    appDir &&
    (yield* realPath(executablePath)).startsWith(
      `${(yield* realPath(appDir)).replace(/\/+$/u, "")}/`,
    )
      ? Option.filter(environment.appImagePath, path.isAbsolute)
      : Option.none<string>();

  const readOwnEntry = readOwnLauncherEntry(entryPath).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
  );

  const occupied = Effect.gen(function* () {
    return (yield* fs.readLink(entryPath).pipe(Effect.isSuccess)) || (yield* fs.exists(entryPath));
  });

  /** An entry made by hand or by a tool such as Gear Lever that already lists the app. */
  const findOtherEntry = Effect.fn("DesktopLinuxLauncherEntry.findOtherEntry")(function* (
    appImage: string,
    ownsEntry: boolean,
  ) {
    const files = yield* fs.readDirectory(applicationsDir).pipe(Effect.orElseSucceed(() => []));
    const realAppImage = yield* realPath(appImage);
    for (const file of files.toSorted()) {
      if (
        !file.endsWith(".desktop") ||
        file === environment.linuxDesktopEntryName ||
        (ownsEntry && file === LAUNCHER_ENTRY_FILE)
      )
        continue;
      const candidate = path.join(applicationsDir, file);
      const content = yield* fs.readFileString(candidate).pipe(Effect.orElseSucceed(() => ""));
      const keys = parseDesktopEntry(content);
      if (keys.get("NoDisplay") === "true" || keys.get("Hidden") === "true") continue;
      if (keys.get("StartupWMClass") === windowClass) return candidate;
      for (const argument of execArguments(keys.get("Exec") ?? "")) {
        if (
          argument === appImage ||
          (path.isAbsolute(argument) && (yield* realPath(argument)) === realAppImage)
        )
          return candidate;
      }
    }
    return null;
  });

  const opensThisApp = Effect.fn("DesktopLinuxLauncherEntry.opensThisApp")(function* (
    target: string,
    appImage: string,
  ) {
    return target === appImage || (yield* realPath(target)) === (yield* realPath(appImage));
  });

  const readState: Effect.Effect<DesktopLauncherEntryState> = Effect.gen(function* () {
    if (Option.isNone(appImagePath)) {
      return {
        availability: environment.platform === "linux" ? "not-appimage" : "not-linux",
        entryPath: null,
        opensOtherApp: null,
        otherEntryPath: null,
      };
    }
    const own = yield* readOwnEntry;
    return {
      availability: "available",
      entryPath: Option.isSome(own) ? entryPath : null,
      opensOtherApp:
        Option.isSome(own) && !(yield* opensThisApp(own.value.target, appImagePath.value))
          ? own.value.target
          : null,
      otherEntryPath: yield* findOtherEntry(appImagePath.value, Option.isSome(own)),
    };
  });

  const render = Effect.fn("DesktopLinuxLauncherEntry.render")(function* (
    appImage: string,
    t3Home: Option.Option<string>,
  ) {
    const iconPath = path.join(
      applicationsDir,
      "..",
      "icons",
      `${environment.linuxDesktopEntryName}.png`,
    );
    return signLauncherEntry(
      renderLauncherEntry({
        displayName: environment.displayName,
        appImagePath: appImage,
        t3Home,
        icon: (yield* exists(iconPath)) ? iconPath : windowClass,
        windowClass,
      }),
    );
  });

  // The launcher may read the folder at any time, so the entry appears complete or not at all.
  const write = (content: string): Effect.Effect<void, PlatformError.PlatformError> => {
    const staging = `${entryPath}.${process.pid}.tmp`;
    return fs.makeDirectory(applicationsDir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(staging, content)),
      Effect.andThen(fs.rename(staging, entryPath)),
      Effect.onError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
    );
  };

  const add = Effect.gen(function* () {
    if (Option.isNone(appImagePath)) {
      return yield* fail(`Only the Linux AppImage can add ${APP_NAME} to the app launcher.`);
    }
    // The desktop entry format does not allow "=" in the program's path.
    if (appImagePath.value.includes("=")) {
      return yield* fail(
        `App launchers cannot open a path with "=". Rename or move ${appImagePath.value} first.`,
      );
    }
    const own = yield* readOwnEntry;
    if (Option.isNone(own)) {
      const other = yield* findOtherEntry(appImagePath.value, false);
      if (other !== null) return yield* fail(`${other} already lists ${APP_NAME}.`);
      if (yield* occupied.pipe(Effect.orElseSucceed(() => true))) {
        return yield* fail(`${entryPath} was changed or made by someone else. Remove it first.`);
      }
    }
    const content = yield* render(
      appImagePath.value,
      Option.map(environment.configuredT3Home, (home) => path.resolve(home)),
    );
    yield* write(content).pipe(
      Effect.mapError((error) => fail(`Could not write ${entryPath}: ${error.message}`)),
    );
    yield* logInfo("added the launcher entry", { entryPath });
    return yield* readState;
  }).pipe(lock.withPermits(1), Effect.withSpan("desktop.launcherEntry.add"));

  const remove = Effect.gen(function* () {
    if (Option.isSome(yield* readOwnEntry)) {
      yield* fs
        .remove(entryPath)
        .pipe(Effect.mapError((error) => fail(`Could not remove ${entryPath}: ${error.message}`)));
      yield* logInfo("removed the launcher entry", { entryPath });
    } else if (yield* occupied.pipe(Effect.orElseSucceed(() => true))) {
      return yield* fail(`${entryPath} was changed or made by someone else. Remove it yourself.`);
    }
    return yield* readState;
  }).pipe(lock.withPermits(1), Effect.withSpan("desktop.launcherEntry.remove"));

  const refresh = Effect.gen(function* () {
    if (Option.isNone(appImagePath) || appImagePath.value.includes("=")) return;
    const own = yield* readOwnEntry;
    if (Option.isNone(own)) return;
    const { target, t3Home, content } = own.value;
    const same = yield* opensThisApp(target, appImagePath.value);
    // Another copy that still exists is the user's choice; running this one once is not a move.
    if (!same && (yield* fs.exists(target))) return;
    const next = yield* render(same ? target : appImagePath.value, t3Home);
    if (next === content) return;
    yield* write(next);
    yield* logInfo("updated the launcher entry", { entryPath, moved: !same });
  }).pipe(
    Effect.catch((error) =>
      logWarning("could not update the launcher entry", { entryPath, category: error._tag }),
    ),
    lock.withPermits(1),
    Effect.withSpan("desktop.launcherEntry.refresh"),
  );

  return DesktopLinuxLauncherEntry.of({ state: readState, add, remove, refresh });
});

export const layer = Layer.effect(DesktopLinuxLauncherEntry, make);
