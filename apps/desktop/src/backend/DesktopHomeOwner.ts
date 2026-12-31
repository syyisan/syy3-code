// @effect-diagnostics nodeBuiltinImport:off - Probes the server's native SQLite ownership lock.
import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import { BACKEND_QUIT_STOP_TIMEOUT } from "./DesktopBackendManager.ts";
import { APP_CLI_COMMAND, APP_NAME } from "@t3tools/shared/appIdentity";
import { isUpstreamStateDir } from "@t3tools/shared/upstreamHome";

// The fields of the server's `server-runtime.json` that identify the owner of a T3 home.
const HomeOwnerRuntimeState = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
});
export type HomeOwner = typeof HomeOwnerRuntimeState.Type;

const decodeHomeOwner = Schema.decodeUnknownOption(Schema.fromJsonString(HomeOwnerRuntimeState));

/** Signal 0 only probes existence; EPERM still means alive. */
const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Whether a server holds the T3 home's ownership lock (an exclusive transaction on
 * `server-owner.sqlite`). A read-only read is refused with SQLITE_BUSY only while it is held.
 */
export const isHomeOwnershipLocked = Effect.fn("DesktopHomeOwner.isHomeOwnershipLocked")(
  function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const lockPath = path.join(stateDir, "server-owner.sqlite");
    return yield* Effect.sync(() => {
      try {
        const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
        try {
          db.exec("PRAGMA busy_timeout = 0");
          db.prepare("SELECT count(*) FROM sqlite_master").get();
          return false;
        } finally {
          db.close();
        }
      } catch (cause) {
        // Anything but SQLITE_BUSY (a missing file included) leaves the decision to the backend.
        return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
      }
    });
  },
);

// A quitting app's backend holds the lock until it exits, which can outlast the relaunch of an update.
const HOME_OWNERSHIP_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
const HOME_OWNERSHIP_RELEASE_POLL_INTERVAL = Duration.millis(250);

/** Whether the ownership lock is free, or frees within the grace a shutting-down server needs. */
export const awaitHomeOwnershipRelease = Effect.fn("DesktopHomeOwner.awaitHomeOwnershipRelease")(
  function* () {
    while (yield* isHomeOwnershipLocked()) {
      yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
  Effect.timeoutOrElse({
    duration: HOME_OWNERSHIP_RELEASE_GRACE,
    orElse: () => Effect.succeed(false),
  }),
);

/** The live server recorded as owning the desktop's T3 home. Only call once the ownership lock is known held: a live PID alone may be reused. */
export const readLiveHomeOwner = Effect.fn("DesktopHomeOwner.readLiveHomeOwner")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fs
    .readFileString(path.join(stateDir, "server-runtime.json"))
    .pipe(Effect.option);
  return Option.flatMap(raw, decodeHomeOwner).pipe(
    Option.filter((owner) => isProcessAlive(owner.pid)),
  );
});

/**
 * The live owner once it has recorded itself. A starting server takes the lock first and writes its
 * record only when it serves HTTP, so a missing record under a held lock is given the grace to appear.
 */
export const awaitLiveHomeOwner = Effect.fn("DesktopHomeOwner.awaitLiveHomeOwner")(function* () {
  const deadline =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(HOME_OWNERSHIP_RELEASE_GRACE);
  while (true) {
    const owner = yield* readLiveHomeOwner();
    if (
      Option.isSome(owner) ||
      (yield* Clock.currentTimeMillis) >= deadline ||
      !(yield* isHomeOwnershipLocked())
    ) {
      return owner;
    }
    yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
  }
});

/** T3 Code or M3 Code holds the lock, so no command of this app can stop that server. */
const upstreamOwnedMessage = (baseDir: string): string =>
  m(
    msg(
      "T3 Code or M3 Code is running on the data folder {folder}. {appName} cannot share it. Unset T3CODE_HOME, or set it to a separate folder for {appName}, then reopen {appName}. Nothing was changed.",
    ),
    { appName: APP_NAME, folder: baseDir },
  );

export const isUpstreamOwned = Effect.fn("DesktopHomeOwner.isUpstreamOwned")(function* () {
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  return yield* Effect.sync(() => isUpstreamStateDir(stateDir));
});

/** Why the desktop's home, whose lock another server holds, cannot be used. */
export const describeHeldHome = Effect.fn("DesktopHomeOwner.describeHeldHome")(function* () {
  const { baseDir } = yield* DesktopEnvironment.DesktopEnvironment;
  return (yield* isUpstreamOwned())
    ? upstreamOwnedMessage(baseDir)
    : homeOwnedMessage(yield* readLiveHomeOwner(), baseDir);
});

/**
 * For a home whose owner is unknown. `baseDir` is the home itself (not its `userdata`), or null
 * when the backend's home is not known here, as for a WSL distro without an absolute T3CODE_HOME.
 */
export const unknownHomeOwnerMessage = (baseDir: string | null): string =>
  baseDir === null
    ? m(
        msg(
          "Another {appName} server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try `{cli} update`. If the older launcher cannot update, run `{cli} service uninstall` and optionally reinstall with `{cli} service install` from a current CLI. Pass `--base-dir` with the service's data directory to each command. Then reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
          { appName: APP_NAME, cli: APP_CLI_COMMAND },
        ),
      )
    : m(
        msg(
          "Another {appName} server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try `{cli} update`. If the older launcher cannot update, run `{cli} service uninstall` and optionally reinstall with `{cli} service install` from a current CLI. Pass `{flag}` to each command. Then reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
        ),
        { appName: APP_NAME, cli: APP_CLI_COMMAND, flag: `--base-dir "${baseDir}"` },
      );

/** `baseDir` is the home itself, not its `userdata` state directory. */
export const homeOwnedMessage = (owner: Option.Option<HomeOwner>, baseDir: string): string =>
  Option.match(owner, {
    onNone: () => unknownHomeOwnerMessage(baseDir),
    onSome: (owner) => {
      const variables = {
        appName: APP_NAME,
        cli: APP_CLI_COMMAND,
        command: `${APP_CLI_COMMAND} service uninstall --base-dir "${baseDir}"`,
        pid: String(owner.pid),
        port: String(owner.port),
        version: owner.serverVersion ?? "",
      };
      if (owner.serviceManaged) {
        return owner.serverVersion
          ? m(
              msg(
                "The {appName} background service is using this data folder (PID {pid}, port {port}, version {version}). Stop it with `{command}` and reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
              ),
              variables,
            )
          : m(
              msg(
                "The {appName} background service is using this data folder (PID {pid}, port {port}). Stop it with `{command}` and reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
              ),
              variables,
            );
      }
      return owner.serverVersion
        ? m(
            msg(
              "Another {appName} server (for example `{cli} serve`, or one started over SSH) is using this data folder (PID {pid}, port {port}, version {version}). If a {appName} app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
            ),
            variables,
          )
        : m(
            msg(
              "Another {appName} server (for example `{cli} serve`, or one started over SSH) is using this data folder (PID {pid}, port {port}). If a {appName} app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen {appName}. You can also set a separate T3CODE_HOME and pair with the running server.",
            ),
            variables,
          );
    },
  });

export const TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE = 0;

/** Offers to open without a local server while the background service owns this home. */
export const serviceOwnedHomePrompt = (): Electron.MessageBoxOptions => ({
  type: "warning",
  message: m(msg("Turn off local environment?")),
  detail: m(
    msg(
      "The background service is already running, so {appName} can't start its own server. The service keeps running, and you can connect to it in Settings → Environments.",
    ),
    { appName: APP_NAME },
  ),
  buttons: [m(msg("Turn off and open")), m(msg("Quit", { $context: "button, quits the app" }))],
  defaultId: TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE,
  cancelId: 1,
});
