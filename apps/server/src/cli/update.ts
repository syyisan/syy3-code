import { APP_CLI_COMMAND, APP_NAME, APP_SERVICE_NAME } from "@t3tools/shared/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHANNELS,
  cliReleaseIndexPageUrl,
  cliUpdateChannelOf,
  isOfferedOnCliChannel,
  newestCliReleaseVersion,
  releaseAssetUrl,
  updateFeedFileName,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import { updateFeedVersion } from "@t3tools/shared/updateFeed";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  ensurePinnedRuntimeInstalled,
  findPosixLaunchers,
  generatedWindowsShimTarget,
  launcherOwnsVersionsDir,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
  prunePinnedRuntimes,
  recordPinnedRuntimeLauncher,
  resolveLauncherPath,
  windowsShimTarget,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  parseServiceState,
  SERVICE_STATE_FILE,
  serviceStateHasPendingUpdate,
  serviceStateUpdateOf,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import { ServiceSelectionLockedError } from "../cloud/serviceSelectionLock.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  managedDefaultUpdateChannel,
  managedUpdateMirror,
  managedUpdateRefusal,
} from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { followLauncherSymlinks, hostShellWord } from "./invocation.ts";
import { plainError } from "./plainError.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  readonly [plainError] = this.cause === undefined;
  override get message(): string {
    return this.reason;
  }
}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

export const resolveNewestVersion = Effect.fn("cli.update.resolve_newest")(function* (
  channel: CliReleaseChannel,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;
  // GitHub includes every asset and release note. Try a short first page for frequent
  // background checks, then restart at page one at full size to avoid skipping releases.
  const recentCount = channel === "nightly" ? 5 : 20;
  for (let page = channel === "preview" ? 1 : 0; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const url = page === 0 ? cliReleaseIndexPageUrl(1, recentCount) : cliReleaseIndexPageUrl(page);
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError(
        (cause) =>
          new CliUpdateError({ reason: `Could not list ${APP_CLI_COMMAND} releases.`, cause }),
      ),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new CliUpdateError({ reason: `Timed out listing ${APP_CLI_COMMAND} releases.` }),
          ),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `The ${APP_CLI_COMMAND} release index had an unexpected shape.`,
            cause,
          }),
      ),
    );
    const version = newestCliReleaseVersion(releases, channel);
    if (version !== undefined) return version;
    if (releases.length === 0) break;
  }
  return yield* new CliUpdateError({ reason: `No published ${channel} release was found.` });
});

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") {
    return yield* new CliUpdateError({
      reason: `${mirror.organization}'s update mirror has no preview builds.`,
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new CliUpdateError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const version = updateFeedVersion(body);
  if (
    version === undefined ||
    !isExactServiceVersion(version) ||
    !isOfferedOnCliChannel(version, channel)
  ) {
    return yield* unreadable;
  }
  return version;
});

/**
 * Only a launcher that already points into this home's `runtime/versions` tree is touched; a
 * plain copy of the executable, or a launcher for some other install, is left alone. It is
 * recorded before it moves, so prune never meets a repointed launcher it does not know about.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not record the ${APP_CLI_COMMAND} launcher at ${launcher}.`,
            cause,
          }),
      ),
    );

  if (platform === "win32") {
    // A shim written through the physical home still belongs to a home named through a junction.
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    // So does a shim written through a junction to this home.
    const ownsTarget = (candidate: string) =>
      launcherOwnsVersionsDir(path, versionsDir, candidate) ||
      launcherOwnsVersionsDir(path, realVersionsDir, candidate)
        ? Effect.succeed(true)
        : fs.realPath(candidate).pipe(
            Effect.map((real) => launcherOwnsVersionsDir(path, realVersionsDir, real)),
            Effect.orElseSucceed(() => false),
          );
    const repointed: Array<string> = [];
    for (const shimPath of yield* findWindowsShims(input.launchedAs, versionsDir)) {
      const current = yield* fs.readFileString(shimPath).pipe(Effect.option);
      // Only a shim exactly as written; an edited one is the user's own wrapper.
      const quoted = Option.isSome(current) ? generatedWindowsShimTarget(current.value) : undefined;
      if (quoted === undefined || !(yield* ownsTarget(quoted))) continue;
      yield* remember(shimPath);
      yield* fs.writeFileString(shimPath, `@echo off\r\n"${input.targetEntryPath}" %*`).pipe(
        Effect.mapError(
          (cause) =>
            new CliUpdateError({
              reason: `Could not rewrite the ${APP_CLI_COMMAND} launcher at ${shimPath}.`,
              cause,
            }),
        ),
      );
      repointed.push(shimPath);
    }
    return Option.fromNullishOr(repointed[0]);
  }

  // Keep outer aliases intact. A legacy launcher is the link that points into runtime/versions.
  const legacy = yield* followLauncherSymlinks(input.launchedAs);
  const launchers = yield* findPosixLaunchers({
    launchedAs: legacy?.launcher ?? input.launchedAs,
    versionsDir,
  });
  for (const launcher of launchers) {
    yield* remember(launcher);
    yield* writePosixLauncher({
      launcher,
      executable: input.targetEntryPath,
      exclusive: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not repoint the ${APP_CLI_COMMAND} launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
  }
  return Option.fromNullishOr(launchers[0]);
});

/** Windows executables see their own path, so locate the installer shims by matching their target. */
const findWindowsShims = Effect.fn("cli.update.find_windows_shims")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const candidates = [
    ...(environment["T3CODE_INSTALL_BIN_DIR"] ? [environment["T3CODE_INSTALL_BIN_DIR"]] : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ]
    .filter((entry) => entry.trim().length > 0)
    .map((directory) => ({
      shimPath: path.join(directory, `${APP_CLI_COMMAND}.cmd`),
      parseTarget: windowsShimTarget,
    }));
  if (versionsDir !== undefined) {
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const shimPath of recorded.split(/\r?\n/)) {
      if (
        path.isAbsolute(shimPath) &&
        path.basename(shimPath).toLowerCase() === `${APP_CLI_COMMAND.toLowerCase()}.cmd`
      ) {
        candidates.push({ shimPath, parseTarget: generatedWindowsShimTarget });
      }
    }
  }
  const shims: Array<string> = [];
  const seen = new Set<string>();
  for (const { shimPath, parseTarget } of candidates) {
    const key = path.resolve(shimPath).toLowerCase();
    if (seen.has(key)) continue;
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = parseTarget(contents.value);
    if (
      target !== undefined &&
      path.resolve(target).toLowerCase() === path.resolve(executablePath).toLowerCase()
    ) {
      seen.add(key);
      shims.push(shimPath);
    }
  }
  return shims;
});

/** The first of {@link findWindowsShims}: the shim a user most likely ran. */
export const findWindowsShim = (executablePath: string, versionsDir?: string) =>
  findWindowsShims(executablePath, versionsDir).pipe(Effect.map((shims) => shims[0]));

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      `Release channel to follow. Defaults to the channel this ${APP_CLI_COMMAND} was published on.`,
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    `Download a newer ${APP_CLI_COMMAND} and switch this machine to it, including the background service when one is installed.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliService.layer(config),
            ProcessRunner.layer,
            FetchHttpClient.layer,
            ManagedPolicy.layer,
          ),
        ),
      );
    }),
  ),
);

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  readonly serviceInstalled: boolean;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (input.serviceInstalled && (yield* belongsToBootService(state.value.pid))) return undefined;
  return state.value;
});

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return Option.isSome(cgroup) && cgroup.value.includes(`/${APP_SERVICE_NAME}.service`);
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

const OTHER_UPDATE_WAIT = Duration.minutes(2);
const OTHER_UPDATE_POLL = Duration.seconds(1);

/**
 * Waits for an update that the app or another terminal started, and returns whether one was
 * running and moved the service to `targetVersion`. Installing over it would stop the service
 * in the middle of that update, only to be refused.
 */
const waitForOtherUpdate = Effect.fn("cli.update.wait_for_other_update")(function* (input: {
  readonly baseDir: string;
  readonly targetVersion: string;
  readonly installedVersion: string | undefined;
  /** Nothing finishes the update until the service starts again. */
  readonly serviceStopped: boolean;
  readonly logPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { targetVersion } = input;
  const statePath = path.join(input.baseDir, "runtime", SERVICE_STATE_FILE);
  const readState = fs.readFileString(statePath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
    }),
    Effect.retry({ times: 5, schedule: Schedule.spaced("100 millis") }),
    Effect.mapError(
      (cause) =>
        new CliUpdateError({
          reason: `Could not read ${statePath}, so ${APP_NAME} cannot tell whether the background service is updating. Check that the file is readable, then retry.`,
          cause,
        }),
    ),
    Effect.flatMap((text) => {
      if (text === undefined) return Effect.succeed({ pending: false, state: undefined });
      const state = parseServiceState(text);
      // A newer launcher can record a pending update this CLI cannot decode.
      if (serviceStateHasPendingUpdate(text)) return Effect.succeed({ pending: true, state });
      return Effect.try({
        try: () => ({ pending: serviceStateUpdateOf(text)?.pending === true, state }),
        catch: (cause) =>
          new CliUpdateError({
            reason: `Could not read ${statePath}, so ${APP_NAME} cannot tell whether the background service is updating. Check that the file is valid, then retry.`,
            cause,
          }),
      });
    }),
  );
  const recovery = `Run \`${APP_CLI_COMMAND} service restart\`, which finishes that update or returns to the previous version, then run \`${APP_CLI_COMMAND} update\` again. The service log is ${input.logPath}.`;

  const waits = Math.ceil(
    Duration.toMillis(OTHER_UPDATE_WAIT) / Duration.toMillis(OTHER_UPDATE_POLL),
  );
  for (let wait = 0; ; wait += 1) {
    const { pending, state } = yield* readState;
    const version = state?.update?.targetVersion;
    if (!pending) {
      if (state?.activeVersion === targetVersion && state.update?.status === "committed") {
        return wait > 0 || (!input.serviceStopped && input.installedVersion !== targetVersion);
      }
      if (wait === 0) return false;
      const outcome = version === targetVersion ? state?.update : undefined;
      const detail = outcome !== undefined && "reason" in outcome ? ` (${outcome.reason})` : "";
      return yield* new CliUpdateError({
        reason: `The other update to ${targetVersion} did not complete${detail}${state === undefined ? "" : `; the background service is on ${state.activeVersion}`}. Run \`${APP_CLI_COMMAND} update\` again to retry. The service log is ${input.logPath}.`,
      });
    }
    if (input.serviceStopped) {
      return yield* new CliUpdateError({
        reason: `An earlier update${version === undefined ? "" : ` to ${version}`} did not finish, and the background service is stopped. ${recovery}`,
      });
    }
    if (version !== targetVersion) {
      return yield* new CliUpdateError({
        reason: `Another update${version === undefined ? "" : ` to ${version}`} is in progress. Wait for it to finish, then run this command again. If it does not finish: ${recovery}`,
      });
    }
    if (wait === 0) {
      yield* Console.log(
        `  Another update to ${targetVersion} is already in progress. Waiting up to ${Duration.toMinutes(OTHER_UPDATE_WAIT)} minutes for it to finish...`,
      );
    }
    if (wait === waits) {
      return yield* new CliUpdateError({
        reason: `Another update to ${targetVersion} is still in progress. A large database can take up to 30 minutes to upgrade; run \`${APP_CLI_COMMAND} service status\` to see when it is done. If it does not finish: ${recovery}`,
      });
    }
    yield* Effect.sleep(OTHER_UPDATE_POLL);
  }
});

/** Only what the user can act on prints without a stack; an unexpected failure keeps its cause. */
const isUnexpectedServiceFailure = (error: { readonly _tag: string; readonly cause?: unknown }) =>
  error._tag === "BootServiceCommandError" ||
  (error._tag === "BootServiceInstallError" &&
    !(error.cause instanceof ServiceSelectionLockedError));

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);

  const currentVersion = packageJson.version;
  const defaultChannel = managedDefaultUpdateChannel(policy.document, currentVersion);
  const channel = input.channel ?? defaultChannel;
  const refusal = managedUpdateRefusal(
    policy.document,
    input.requestedVersion === undefined ? channel : cliUpdateChannelOf(input.requestedVersion),
  );
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (input.requestedVersion !== undefined && !isExactServiceVersion(input.requestedVersion)) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact ${APP_CLI_COMMAND} version.`,
    });
  }
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const targetVersion = yield* (
    input.requestedVersion !== undefined
      ? Effect.succeed(input.requestedVersion)
      : mirror === undefined
        ? resolveNewestVersion(channel)
        : resolveMirrorVersion(mirror, channel)
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));
  const targetChannel = cliUpdateChannelOf(targetVersion);

  if (targetChannel === "preview" && defaultChannel !== "preview") {
    yield* Console.log(
      [
        `${APP_NAME}@${targetVersion} is a preview build.`,
        "  Preview builds are cut by maintainers from unreleased branches to exercise the release",
        "  pipeline. They can be broken, receive no fixes, and are never offered as updates; you",
        `  will have to switch back to ${defaultChannel} yourself with \`${APP_CLI_COMMAND} update --channel ${defaultChannel} --allow-downgrade\`.`,
      ].join("\n"),
    );
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUpdateError({
        reason:
          "Refusing to install a preview build without confirmation. Run this from a terminal to confirm, or pass --channel preview from an interactive shell.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Install the preview build anyway?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceInstalled,
  });
  const serviceVersion = serviceInstalled ? status.installedVersion : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `${APP_CLI_COMMAND} and its background service are already on ${targetVersion} (${targetChannel}).`
        : `${APP_CLI_COMMAND} is already on ${targetVersion} (${targetChannel}).`,
    );
    return;
  }
  if (!input.allowDowngrade && compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    return yield* new CliUpdateError({
      reason: `${APP_NAME}@${targetVersion} is older than the installed ${newestInstalled}. Pass --allow-downgrade to install it anyway.`,
    });
  }

  const waitForOther = waitForOtherUpdate({
    baseDir: input.baseDir,
    targetVersion,
    installedVersion: serviceVersion,
    serviceStopped: status.problems?.includes("service-stopped") === true,
    logPath: status.logPath,
  });
  // Set once the service needs nothing more from this command.
  let serviceSettled = serviceCurrent || (serviceInstalled && (yield* waitForOther));
  if (executableCurrent && serviceSettled) {
    yield* Console.log(
      `The other update finished. ${APP_CLI_COMMAND} and its background service are on ${targetVersion} (${targetChannel}).`,
    );
    return;
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion} (${targetChannel}).`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion} (${targetChannel}).`
        : alreadyOnDisk
          ? `Switching ${APP_NAME}`
          : `Updating ${APP_NAME}`,
    executableCurrent
      ? ""
      : `${currentVersion} → ${targetVersion}${targetChannel === "stable" ? "" : ` (${targetChannel})`}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceSettled) {
    yield* Console.log(
      `  A background service is installed for this ${APP_NAME} home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.`,
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        `  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run \`${APP_CLI_COMMAND} service restart\` later.`,
      );
    }
  }

  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl: mirror?.feedUrl ?? (environment[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined),
    requirePublishedRelease: mirror !== undefined,
    validate: (runtime) =>
      runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `${APP_NAME}@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so ${APP_CLI_COMMAND} did not switch to it.`,
                  }),
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(isUnpublishedRelease, () =>
      Effect.fail(
        new CliUpdateError({
          reason:
            mirror === undefined
              ? `No release archive was published for ${APP_NAME}@${targetVersion}.`
              : `${mirror.organization}'s update mirror has no ${APP_NAME}@${targetVersion} for this machine.`,
        }),
      ),
    ),
  );

  // Look again before changing the CLI launcher: the download above can take minutes.
  if (serviceInstalled && !serviceSettled) serviceSettled = yield* waitForOther;

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceSettled) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) =>
        target.install({ allowDowngrade: input.allowDowngrade, start: restartService }),
      ),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError((error) => {
        const detail =
          error._tag === "BootServiceInstallError" &&
          error.cause instanceof ServiceSelectionLockedError
            ? `another install or update is still changing it. Wait for that to finish, then run \`${APP_CLI_COMMAND} update\` again.`
            : error.message;
        return new CliUpdateError({
          reason: `${APP_NAME}@${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${detail}`,
          ...(isUnexpectedServiceFailure(error) ? { cause: error } : {}),
        });
      }),
    );
  }

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const unit = yield* fs
      .readFile(status.unitPath)
      .pipe(Effect.map(decodeServiceUnit), Effect.option);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references: Option.toArray(Option.flatMapNullishOr(unit, BootService.bootServiceProgramOf)),
    });
  }

  progress.success(`Installed ${APP_NAME} ${targetVersion}`);
  if (Option.isSome(repointed)) {
    yield* Console.log(`  Run ${APP_CLI_COMMAND} to get started.\n`);
  } else {
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const entry =
      platform === "win32" ? runtime.entryPath : hostShellWord(platform, runtime.entryPath);
    yield* Console.log(`  Run ${entry}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceSettled) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`${APP_CLI_COMMAND} service restart\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its data folder could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});
