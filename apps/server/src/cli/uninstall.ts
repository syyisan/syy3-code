// @effect-diagnostics nodeBuiltinImport:off
// Windows cleanup must outlive this executable to delete its directory; scoped ChildProcess kills children on exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  APP_CLI_COMMAND,
  APP_CLI_SHIM_MARKER,
  APP_DISPLAY_NAMES,
  APP_HOME_DIR_NAME,
  APP_ID,
  APP_NAME,
  APP_PROFILE_NAME,
  APP_PROFILE_NAMES,
  FORBIDDEN_SHARED_HOME_DIR_NAMES,
} from "@t3tools/shared/appIdentity";
import { findAppHomeWork } from "@t3tools/shared/appHomeWork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  findLinkHandlerFiles,
  LAUNCHER_ENTRY_FILE,
  readOwnLauncherEntry,
  readScriptApp,
  withEmptiedFolder,
} from "@t3tools/shared/linuxDesktopFiles";
import {
  isSafeAppHomeDirectory,
  isSafeAppRemovalPath,
  normalizePathForGuard,
} from "@t3tools/shared/path";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import {
  findPosixLauncher,
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { plainError } from "./plainError.ts";
import * as CliService from "./service.ts";
import { awaitDetachedSpawn } from "../process/windowsVerbatimSpawn.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { findWindowsShim } from "./update.ts";

export class CliUninstallError extends Schema.TaggedError<CliUninstallError>()(
  "CliUninstallError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  readonly [plainError] = this.cause === undefined;
  override get message(): string {
    return this.reason;
  }
}

export interface UninstallPlan {
  readonly service: boolean;
  readonly otherHomeService: string | undefined;
  /** The unit of an installed service whose T3 home could not be read. */
  readonly unknownHomeService: string | undefined;
  readonly versionsDir: string;
  readonly launchers: ReadonlyArray<string>;
  readonly desktopShims: ReadonlyArray<string>;
  readonly runtimeDir: string | undefined;
  readonly userdataDir: string;
  readonly baseDir: string | undefined;
  readonly completePaths: ReadonlyArray<string>;
  /** An app launcher entry left alone, because it opens an AppImage this uninstall does not know. */
  readonly otherLauncherEntry: { readonly path: string; readonly target: string } | undefined;
}

const DESKTOP_CLI_SHIM_MARKERS = [APP_CLI_SHIM_MARKER] as const;

const APP_DATA_PROFILE_NAMES = APP_PROFILE_NAMES;

const MAC_APP_BUNDLES = [
  `${APP_NAME}.app`,
  `${APP_NAME} (Beta).app`,
  `${APP_NAME} (Nightly).app`,
] as const;

const MAC_CACHE_NAMES = [APP_ID, `${APP_ID}.ShipIt`, ...APP_DISPLAY_NAMES] as const;

const MAC_PREFERENCE_FILES = [`${APP_ID}.plist`, `${APP_ID}.helper.plist`] as const;

const MAC_SAVED_STATE_DIRS = [`${APP_ID}.savedState`] as const;

const MAC_LOG_DIRS = [...APP_DISPLAY_NAMES, APP_PROFILE_NAME] as const;

const MAC_BUNDLE_STORAGE_IDS = [APP_ID] as const;

const LINUX_CACHE_NAMES = [APP_NAME, ...APP_PROFILE_NAMES] as const;

const WINDOWS_LOCAL_APP_DATA_NAMES = [
  APP_NAME,
  `${APP_NAME}-updater`,
  `Programs\\${APP_NAME}`,
  `Programs\\${APP_NAME} (Nightly)`,
] as const;

/** Rejects user home, forbidden upstream homes (`.t3`/`.m3`), and paths inside them for uninstall. */
export function isSafeHomeDir(input: {
  readonly path: Path.Path;
  readonly candidate: string;
  readonly homeDir: string;
  readonly realPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): boolean {
  return isSafeAppHomeDirectory({
    path: input.path,
    candidate: input.candidate,
    homeDirectory: input.homeDir,
    forbiddenHomeDirNames: FORBIDDEN_SHARED_HOME_DIR_NAMES,
    realPath: input.realPath,
    platform: input.platform,
  });
}

function isSafeCompleteRemovalPath(input: {
  readonly path: Path.Path;
  readonly candidate: string;
  readonly homeDir: string;
  readonly appDataDir: string;
  readonly platform?: NodeJS.Platform | undefined;
}): boolean {
  return isSafeAppRemovalPath({
    path: input.path,
    candidate: input.candidate,
    homeDirectory: input.homeDir,
    appDataDirectory: input.appDataDir,
    forbiddenHomeDirNames: FORBIDDEN_SHARED_HOME_DIR_NAMES,
    platform: input.platform,
  });
}

/** Candidate OS-level desktop app, cache, preference, and state paths removed by `--all`. */
export function collectCompleteRemovalCandidates(input: {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): ReadonlyArray<string> {
  const { path, platform, homeDir, env } = input;
  const appDataDir =
    platform === "win32"
      ? env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming")
      : platform === "darwin"
        ? path.join(homeDir, "Library", "Application Support")
        : env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");

  const candidates: Array<string> = APP_DATA_PROFILE_NAMES.map((name) =>
    path.join(appDataDir, name),
  );

  if (platform === "darwin") {
    for (const bundle of MAC_APP_BUNDLES) {
      candidates.push(path.join("/Applications", bundle));
      candidates.push(path.join(homeDir, "Applications", bundle));
    }
    const libraryDir = path.join(homeDir, "Library");
    for (const name of MAC_CACHE_NAMES) {
      candidates.push(path.join(libraryDir, "Caches", name));
    }
    for (const file of MAC_PREFERENCE_FILES) {
      candidates.push(path.join(libraryDir, "Preferences", file));
    }
    for (const dir of MAC_SAVED_STATE_DIRS) {
      candidates.push(path.join(libraryDir, "Saved Application State", dir));
    }
    for (const dir of MAC_LOG_DIRS) {
      candidates.push(path.join(libraryDir, "Logs", dir));
    }
    for (const id of MAC_BUNDLE_STORAGE_IDS) {
      candidates.push(path.join(libraryDir, "HTTPStorages", id));
      candidates.push(path.join(libraryDir, "WebKit", id));
    }
  } else if (platform === "linux") {
    const xdgCacheHome = env.XDG_CACHE_HOME?.trim() || path.join(homeDir, ".cache");
    const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");
    for (const name of LINUX_CACHE_NAMES) {
      candidates.push(path.join(xdgCacheHome, name));
    }
    candidates.push(
      path.join(xdgDataHome, "applications", `${APP_ID}.desktop`),
      path.join(xdgDataHome, "applications", `${APP_ID}.dev.desktop`),
      path.join(xdgDataHome, "applications", `${APP_NAME}-url-handler.desktop`),
    );
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
    for (const name of WINDOWS_LOCAL_APP_DATA_NAMES) {
      candidates.push(path.join(localAppData, name));
    }
  }

  const seen = new Set<string>();
  const safe: Array<string> = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = normalizePathForGuard(path, resolved, platform);
    if (seen.has(key)) continue;
    if (!isSafeCompleteRemovalPath({ path, candidate: resolved, homeDir, appDataDir, platform })) {
      continue;
    }
    seen.add(key);
    safe.push(resolved);
  }
  return safe;
}

/** Finds desktop-installed CLI symlinks/shims in standard user bin directories. */
export const findDesktopShimLaunchers = Effect.fn("cli.uninstall.find_desktop_shims")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const dirs =
    platform === "darwin"
      ? [
          path.join(homeDir, ".local", "bin"),
          path.join(homeDir, "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]
      : platform === "win32"
        ? [path.join(homeDir, ".local", "bin")]
        : [path.join(homeDir, ".local", "bin"), path.join(homeDir, "bin")];
  const names = platform === "win32" ? [`${APP_CLI_COMMAND}.cmd`] : [APP_CLI_COMMAND];
  const found: Array<string> = [];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      const info = yield* fs.stat(candidate).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) > 16_384) {
        continue;
      }
      const contents = yield* fs.readFileString(candidate).pipe(Effect.orElseSucceed(() => ""));
      if (DESKTOP_CLI_SHIM_MARKERS.some((marker) => contents.includes(marker))) {
        found.push(candidate);
      }
    }
  }
  return found;
});

/**
 * The app launcher entry and link handlers that the desktop app wrote on Linux. The entry goes only
 * when its AppImage is gone, or is one that the removed shims or link handlers start.
 */
const findLinuxDesktopFiles = Effect.fn("cli.uninstall.find_linux_desktop_files")(function* (
  desktopShims: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const applicationsDir = path.join(
    env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share"),
    "applications",
  );
  const realPath = (target: string) => fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  const paths: Array<string> = [];
  const apps = new Set<string>();
  for (const shim of desktopShims) {
    const app = readScriptApp(yield* fs.readFileString(shim).pipe(Effect.orElseSucceed(() => "")));
    if (app !== undefined) apps.add(yield* realPath(app));
  }
  for (const name of [`${APP_ID}.desktop`, `${APP_ID}.dev.desktop`]) {
    const files = yield* findLinkHandlerFiles(applicationsDir, name);
    for (const { app } of files) apps.add(yield* realPath(app));
    paths.push(...(yield* withEmptiedFolder(files.map((file) => file.path))));
  }
  const entryPath = path.join(applicationsDir, LAUNCHER_ENTRY_FILE);
  const entry = Option.getOrUndefined(yield* readOwnLauncherEntry(entryPath));
  if (entry === undefined) return { paths, otherEntry: undefined };
  const targetExists = yield* fs.exists(entry.target).pipe(Effect.orElseSucceed(() => true));
  if (targetExists && !apps.has(yield* realPath(entry.target))) {
    return { paths, otherEntry: { path: entryPath, target: entry.target } };
  }
  return { paths: [...paths, entryPath], otherEntry: undefined };
});

/** Delete only launchers targeting this home's runtime/versions. */
export const findOwnedLauncher = Effect.fn("cli.uninstall.find_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly versionsDir: string;
}) {
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return undefined;
  if (platform === "win32") {
    const shimPath = yield* findWindowsShim(input.launchedAs);
    if (shimPath === undefined) return undefined;
    return (yield* ownsLauncher(shimPath, input.versionsDir)) ? shimPath : undefined;
  }
  return yield* findPosixLauncher({ launchedAs: input.launchedAs, versionsDir: input.versionsDir });
});

/** Where `launcher`'s links lead, one at a time, so a missing last target still shows its path. */
const followLinks = Effect.fn("cli.uninstall.follow_links")(function* (launcher: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targets: Array<string> = [];
  let current = launcher;
  // Linux follows at most 40 links.
  while (targets.length < 40) {
    const link = yield* fs.readLink(current).pipe(Effect.orElseSucceed(() => undefined));
    if (link === undefined) break;
    const directory = path.dirname(current);
    // A relative link starts from the real directory, which a linked parent hides.
    const realDirectory = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
    current = path.resolve(realDirectory, link);
    targets.push(current);
  }
  return targets;
});

/** Whether `launcher` is a link, unedited `t3` script, or unedited `t3.cmd` into this home's runtime/versions. */
const ownsLauncher = Effect.fn("cli.uninstall.owns_launcher")(function* (
  launcher: string,
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const scriptTarget =
    platform === "win32"
      ? yield* fs.readFileString(launcher).pipe(
          Effect.map(generatedWindowsShimTarget),
          Effect.orElseSucceed(() => undefined),
        )
      : yield* readPosixLauncherTarget(launcher);
  // The link or script text keeps a pruned (dangling) target; the real path sees through a
  // symlinked or junctioned T3 home.
  const targets = [
    ...(platform === "win32"
      ? []
      : [
          ...(yield* followLinks(launcher)),
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined)),
        ]),
    scriptTarget,
    scriptTarget !== undefined
      ? yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => undefined))
      : undefined,
  ];
  return targets.some(
    (target) =>
      target !== undefined &&
      (isVersionExecutable(path, versionsDir, target) ||
        isVersionExecutable(path, realVersionsDir, target)),
  );
});

/**
 * Launchers recorded in `runtime/launchers` by the install scripts and `t3 install` that still
 * point into this home's runtime/versions. npx can run a different version than the installed
 * one, so the launcher this process started from does not always name them.
 */
export const findRecordedLaunchers = Effect.fn("cli.uninstall.find_recorded_launchers")(function* (
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs
    .readFileString(path.join(path.dirname(versionsDir), "launchers"))
    .pipe(Effect.orElseSucceed(() => ""));
  const owned: Array<string> = [];
  for (const launcher of recorded.split(/\r?\n/).filter(Boolean)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

/**
 * The `syy3code` launchers in the install bin dir and on PATH that point into this home's
 * runtime/versions. Installs from before launchers were recorded left them unrecorded.
 */
const findUnrecordedLaunchers = Effect.fn("cli.uninstall.find_unrecorded_launchers")(function* (
  versionsDir: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const candidates = [
    // Resolved as `syy3code install` resolves it.
    path.resolve(environment["T3CODE_INSTALL_BIN_DIR"]?.trim() || path.join(home, ".local", "bin")),
    // A relative PATH entry names a different folder in every working directory.
    ...(environment["PATH"] ?? environment["Path"] ?? "")
      .split(platform === "win32" ? ";" : ":")
      .filter((directory) => path.isAbsolute(directory)),
  ]
    .map((directory) =>
      path.join(directory, platform === "win32" ? `${APP_CLI_COMMAND}.cmd` : APP_CLI_COMMAND),
    )
    // A version's own entry on PATH goes with the runtime directory.
    .filter((candidate) => !launcherOwnsVersionsDir(path, versionsDir, candidate));
  const owned: Array<string> = [];
  for (const launcher of new Set(candidates)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

// Verbatim quoting and literal paths, without delayed expansion, starting in System32. ping would
// open a window of its own without headless conhost. Launchers wait for this shell too: cmd.exe
// reopens a .cmd once the CLI exits, and fails the command when the file is gone.
export function spawnWindowsRemoval(
  environment: NodeJS.ProcessEnv,
  targets: { readonly dir?: string | undefined; readonly launchers: ReadonlyArray<string> },
) {
  const ping = windowsSystem32Path(environment, "ping.exe");
  const conhost = windowsSystem32Path(environment, "conhost.exe");
  return NodeChildProcess.spawn(
    environment["ComSpec"] ?? environment["COMSPEC"] ?? windowsSystem32Path(environment, "cmd.exe"),
    [
      "/d",
      "/v:off",
      "/s",
      "/c",
      `"${[
        'start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul',
        ...(targets.dir === undefined ? [] : ['rmdir /s /q "%T3_UNINSTALL_RUNTIME%"']),
        ...targets.launchers.map((_, index) => `del /f /q "%T3_UNINSTALL_LAUNCHER_${index}%"`),
      ].join(" & ")}"`,
    ],
    {
      cwd: NodePath.win32.dirname(ping),
      env: {
        ...process.env,
        T3_UNINSTALL_CONHOST: conhost,
        T3_UNINSTALL_PING: ping,
        ...(targets.dir === undefined ? {} : { T3_UNINSTALL_RUNTIME: targets.dir }),
        ...Object.fromEntries(
          targets.launchers.map((launcher, index) => [`T3_UNINSTALL_LAUNCHER_${index}`, launcher]),
        ),
      },
      windowsVerbatimArguments: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

const planUninstall = Effect.fn("cli.uninstall.plan")(function* (input: {
  readonly baseDir: string;
  readonly complete: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const realBaseDir = yield* fs.realPath(input.baseDir).pipe(
    Effect.map((value): string | undefined => value),
    Effect.orElseSucceed(() => undefined),
  );
  const realHomeDir = yield* fs.realPath(homeDir).pipe(
    Effect.map((value): string | undefined => value),
    Effect.orElseSucceed(() => undefined),
  );
  if (
    !isSafeHomeDir({ path, candidate: input.baseDir, homeDir, realPath: realBaseDir, platform }) ||
    (realHomeDir !== undefined &&
      !isSafeHomeDir({
        path,
        candidate: input.baseDir,
        homeDir: realHomeDir,
        realPath: realBaseDir,
        platform,
      }))
  ) {
    return yield* new CliUninstallError({
      reason: `Refusing to uninstall from "${input.baseDir}" because it targets your home directory or a shared ${FORBIDDEN_SHARED_HOME_DIR_NAMES.join("/")} directory. Point ${APP_NAME}'s home at its own folder (for example "${path.join(homeDir, APP_HOME_DIR_NAME)}").`,
    });
  }

  const service = yield* BootService.BootService;
  const status = yield* service.status;
  const installedBaseDir =
    status.supported && status.installed ? status.installedBaseDir : undefined;
  const servesThisHome = installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const runtimeDir = path.dirname(versionsDir);
  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const launchedFrom = yield* findOwnedLauncher({ launchedAs, versionsDir });
  const baseDirExists = yield* fs.exists(input.baseDir).pipe(Effect.orElseSucceed(() => false));
  const completePaths: Array<string> = [];
  let desktopShims: ReadonlyArray<string> = [];
  let otherLauncherEntry: UninstallPlan["otherLauncherEntry"];
  if (input.complete) {
    desktopShims = yield* findDesktopShimLaunchers();
    const candidates = collectCompleteRemovalCandidates({ path, platform, homeDir, env });
    for (const candidate of candidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        completePaths.push(candidate);
      }
    }
    if (platform === "linux") {
      const desktopFiles = yield* findLinuxDesktopFiles(desktopShims);
      completePaths.push(...desktopFiles.paths);
      otherLauncherEntry = desktopFiles.otherEntry;
    }
  }
  const plan: UninstallPlan = {
    service: servesThisHome,
    otherHomeService: servesThisHome ? undefined : installedBaseDir,
    unknownHomeService:
      status.supported && status.installed && installedBaseDir === undefined
        ? status.unitPath
        : undefined,
    versionsDir,
    launchers: [
      ...new Set([
        ...(launchedFrom === undefined ? [] : [launchedFrom]),
        ...(yield* findRecordedLaunchers(versionsDir)),
        ...(yield* findUnrecordedLaunchers(versionsDir)),
      ]),
    ],
    desktopShims,
    runtimeDir: (yield* fs.exists(runtimeDir).pipe(Effect.orElseSucceed(() => false)))
      ? runtimeDir
      : undefined,
    userdataDir: path.join(input.baseDir, "userdata"),
    baseDir: input.complete && baseDirExists ? input.baseDir : undefined,
    completePaths,
    otherLauncherEntry,
  };
  return plan;
});

export const uninstallCommand = Command.make("uninstall", {
  ...projectLocationFlags,
  all: Flag.Boolean("all").pipe(
    Flag.withAlias("a"),
    Flag.withDescription(
      `Completely remove ${APP_NAME}: also delete all user data, including projects created in ${APP_NAME} and worktrees with uncommitted changes, databases, settings, caches, preferences, and the desktop app.`,
    ),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    `Remove ${APP_NAME} from this machine: the background service, launchers, and downloaded versions. Pass --all to also remove user data, caches, preferences, and the desktop app.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        leaveDirectories: true,
        allowUpstreamHome: true,
      });
      return yield* runUninstall({
        baseDir: config.baseDir,
        complete: flags.all,
        assumeYes: flags.yes,
      }).pipe(Effect.provide(CliService.layer(config)));
    }),
  ),
);

const logLeftForOthers = Effect.fn("cli.uninstall.log_left_for_others")(function* (
  plan: UninstallPlan,
) {
  if (plan.otherLauncherEntry !== undefined) {
    yield* Console.log(
      `Left ${plan.otherLauncherEntry.path}: it opens ${plan.otherLauncherEntry.target}. Delete it yourself if you no longer need it.`,
    );
  }
  if (plan.unknownHomeService !== undefined) {
    yield* Console.log(
      `A ${APP_NAME} service definition was found, but its data folder could not be determined, so it was not removed. Check ${plan.unknownHomeService}.`,
    );
  } else if (plan.otherHomeService !== undefined) {
    yield* Console.log(
      `The ${APP_NAME} service serves ${plan.otherHomeService}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(plan.otherHomeService)}\` to remove it.`,
    );
  }
});

const runUninstall = Effect.fn("cli.uninstall.run")(function* (input: {
  readonly baseDir: string;
  readonly complete: boolean;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const service = yield* BootService.BootService;
  const plan = yield* planUninstall({ baseDir: input.baseDir, complete: input.complete });

  const hasNothing =
    !plan.service &&
    plan.launchers.length === 0 &&
    plan.desktopShims.length === 0 &&
    plan.runtimeDir === undefined &&
    plan.baseDir === undefined &&
    plan.completePaths.length === 0;

  if (hasNothing) {
    yield* Console.log(`Nothing to remove: ${APP_NAME} is not installed for ${input.baseDir}.`);
    if (!(yield* HostProcess.IsExecutable)) {
      yield* Console.log(
        "  This CLI runs from a Node script, so it came with the desktop app or was built from source. Uninstall the desktop app, or delete the checkout.",
      );
    }
    yield* logLeftForOthers(plan);
    return;
  }

  yield* Console.log("This will remove:");
  if (plan.service) yield* Console.log("  the background service (stopping it first)");
  for (const launcher of plan.launchers) yield* Console.log(`  the launcher at ${launcher}`);
  for (const shim of plan.desktopShims) yield* Console.log(`  the desktop CLI launcher at ${shim}`);
  if (plan.baseDir !== undefined) {
    yield* Console.log(`  all ${APP_NAME} data, settings, and versions under ${plan.baseDir}`);
    const work = yield* findAppHomeWork(plan.baseDir);
    if (work.projects !== null) {
      yield* Console.log(
        `    including ${work.projects.count} project folder(s) created in ${APP_NAME}, under ${work.projects.path}`,
      );
    }
    if (work.scratch !== null) {
      yield* Console.log(
        `    including ${work.scratch.count} folder(s) of threads without a project, under ${work.scratch.path}`,
      );
    }
    if (work.worktreesPath !== null) {
      yield* Console.log(
        `    including worktrees and their uncommitted changes, under ${work.worktreesPath}`,
      );
    }
  } else if (plan.runtimeDir !== undefined) {
    yield* Console.log(`  every downloaded version under ${plan.runtimeDir}`);
  }
  for (const target of plan.completePaths) {
    yield* Console.log(`  ${target}`);
  }
  if (plan.baseDir !== undefined) {
    yield* Console.log(
      "This cannot be undone. First commit and push the work you want to keep, or copy its folder somewhere else.",
    );
  }
  if (!input.complete) {
    yield* Console.log(
      `Your projects, threads, and settings under ${plan.userdataDir} are kept. Pass --all to remove ${APP_NAME} completely, including user data, caches, preferences, and the desktop app.`,
    );
  }

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUninstallError({
        reason:
          "Not a terminal, so nothing was removed. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: input.complete
          ? `Permanently remove ${APP_NAME} and ALL its data from this machine?`
          : `Remove ${APP_NAME} from this machine?`,
        initial: false,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  // The prompt can wait a long time; keep a service or launcher that changed hands meanwhile.
  if (plan.service && (yield* service.status).otherBaseDir !== undefined) {
    yield* Console.log(`Left the background service: it now serves another ${APP_NAME} home.`);
  } else if (plan.service) {
    yield* service.uninstall;
    yield* Console.log("Removed the background service.");
  }
  // Check them all before removing any, since an alias stops resolving once its launcher is gone.
  const owned = yield* Effect.filter(plan.launchers, (launcher) =>
    ownsLauncher(launcher, plan.versionsDir),
  );
  const removedAfterExit: Array<string> = [];
  for (const launcher of plan.launchers) {
    if (!owned.includes(launcher)) {
      yield* Console.log(`Left ${launcher}: it no longer runs this installation.`);
      continue;
    }
    if (platform === "win32") {
      removedAfterExit.push(launcher);
      continue;
    }
    yield* fs.remove(launcher, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({
            reason: `Could not remove the launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
    yield* Console.log(`Removed ${launcher}.`);
  }
  for (const shim of plan.desktopShims) {
    if (platform === "win32") {
      removedAfterExit.push(shim);
      continue;
    }
    yield* fs.remove(shim, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({
            reason: `Could not remove the desktop CLI launcher at ${shim}.`,
            cause,
          }),
      ),
    );
    yield* Console.log(`Removed ${shim}.`);
  }
  for (const target of plan.completePaths) {
    yield* fs
      .remove(target, { recursive: true, force: true })
      .pipe(
        Effect.mapError(
          (cause) => new CliUninstallError({ reason: `Could not remove ${target}.`, cause }),
        ),
      );
    yield* Console.log(`Removed ${target}.`);
  }
  const dirToRemove = plan.baseDir ?? plan.runtimeDir;
  // Windows refuses to unlink this running executable; a detached shell removes it after exit.
  if (platform === "win32") {
    const removals = [...removedAfterExit, ...(dirToRemove === undefined ? [] : [dirToRemove])];
    if (removals.length > 0) {
      yield* awaitDetachedSpawn(() =>
        spawnWindowsRemoval(environment, { dir: dirToRemove, launchers: removedAfterExit }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CliUninstallError({
              reason: `Could not schedule removal of ${removals.join(", ")}. Delete it yourself once this window is closed.`,
              cause,
            }),
        ),
      );
    }
    for (const target of removals) {
      yield* Console.log(`${target} will be removed once the CLI exits.`);
    }
  } else if (dirToRemove !== undefined) {
    yield* fs
      .remove(dirToRemove, { recursive: true, force: true })
      .pipe(
        Effect.mapError(
          (cause) => new CliUninstallError({ reason: `Could not remove ${dirToRemove}.`, cause }),
        ),
      );
    yield* Console.log(`Removed ${dirToRemove}.`);
  }
  yield* Console.log("");
  yield* Console.log(
    input.complete
      ? `${APP_NAME} has been completely uninstalled.`
      : `${APP_NAME} is uninstalled. Thanks for trying ${APP_NAME}.`,
  );
  yield* logLeftForOthers(plan);
});
