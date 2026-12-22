import { APP_CLI_COMMAND, APP_NAME } from "@t3tools/shared/appIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { SERVICE_STATE_FILE, serviceStateUpdateOf } from "./serviceProtocol.ts";

export const SERVICE_UPDATE_RETRY_HINT = `Wait for the update to finish or roll back, then retry. If the background service is stopped, run \`${APP_CLI_COMMAND} service restart\` to let the update finish.`;

export class ServiceUpdateInProgressError extends Schema.TaggedError<ServiceUpdateInProgressError>()(
  "ServiceUpdateInProgressError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return `The ${APP_NAME} background service for ${this.baseDir} is updating. If the update rolls back, a change made now would be lost, so nothing was changed. ${SERVICE_UPDATE_RETRY_HINT}`;
  }
}

export class ServiceUpdateStartedError extends Schema.TaggedError<ServiceUpdateStartedError>()(
  "ServiceUpdateStartedError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return `The ${APP_NAME} background service for ${this.baseDir} started updating during this change, so the change may be lost if the update rolls back. Wait for the update to finish or roll back, then check the current state before you retry.`;
  }
}

export class ServiceStateUnreadableError extends Schema.TaggedError<ServiceStateUnreadableError>()(
  "ServiceStateUnreadableError",
  { statePath: Schema.String, changeMade: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.statePath}, so ${APP_NAME} cannot tell whether the background service is updating. ${
      this.changeMade
        ? "The change may be lost if an update rolls back. Check that the file is readable and valid, then check the current state before you retry."
        : "Nothing was changed. Check that the file is readable and valid, then retry."
    }`;
  }
}

export type ServiceUpdateError =
  | ServiceUpdateInProgressError
  | ServiceUpdateStartedError
  | ServiceStateUnreadableError;

const readUpdate = Effect.fn("serviceUpdateGuard.readUpdate")(function* (
  baseDir: string,
  changeMade: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = path.join(baseDir, "runtime", SERVICE_STATE_FILE);
  const unreadable = (cause: unknown) =>
    new ServiceStateUnreadableError({ statePath, changeMade, cause });
  return yield* fs.readFileString(statePath).pipe(
    Effect.flatMap((contents) =>
      Effect.try({ try: () => serviceStateUpdateOf(contents), catch: unreadable }),
    ),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(unreadable(error)),
    }),
    // On Windows, the launcher replacing the file or a scanner can hold it for a moment.
    Effect.retry({ times: 5, schedule: Schedule.spaced("100 millis") }),
  );
});

/** This home's update record, retried while the launcher or a scanner holds it. */
export const readServiceUpdate = (baseDir: string) => readUpdate(baseDir, false);

/** The home a service launcher updates. It only runs `userdata`; a dev server has no launcher. */
const serviceBaseDir = Effect.fn("serviceUpdateGuard.serviceBaseDir")(function* (
  serverRuntimeStatePath: string,
) {
  const path = yield* Path.Path;
  const stateDir = path.dirname(serverRuntimeStatePath);
  return path.basename(stateDir) === "userdata" ? path.dirname(stateDir) : undefined;
});

const refusePending = Effect.fn("serviceUpdateGuard.refusePending")(function* (baseDir: string) {
  const update = yield* readUpdate(baseDir, false);
  if (update?.pending) return yield* new ServiceUpdateInProgressError({ baseDir });
  return update;
});

/** For a command with effects before its database change. The change still needs `outsideServiceUpdate`. */
export const refuseDuringServiceUpdate = Effect.fn("refuseDuringServiceUpdate")(function* (
  serverRuntimeStatePath: string,
) {
  const baseDir = yield* serviceBaseDir(serverRuntimeStatePath);
  if (baseDir !== undefined) yield* refusePending(baseDir);
});

/**
 * Runs a database change made outside the server, and succeeds only if no service update began
 * before it ended. A rollback restores the snapshot taken after the update is recorded as pending,
 * so a change that ended before that record is in the snapshot.
 */
export const outsideServiceUpdate =
  (serverRuntimeStatePath: string) =>
  <A, E, R>(
    change: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ServiceUpdateError, R | FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const baseDir = yield* serviceBaseDir(serverRuntimeStatePath);
      if (baseDir === undefined) return yield* change;
      const before = yield* refusePending(baseDir);
      const result = yield* change;
      const after = yield* readUpdate(baseDir, true);
      // A record that went away says nothing about what ran in between.
      if (after?.pending === true || after?.id !== before?.id) {
        return yield* new ServiceUpdateStartedError({ baseDir });
      }
      return result;
    });
