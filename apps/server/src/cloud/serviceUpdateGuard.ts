import { APP_CLI_COMMAND, APP_NAME } from "@t3tools/shared/appIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { SERVICE_STATE_FILE, serviceStateUpdateOf } from "./serviceProtocol.ts";

const RETRY_HINT = `Wait for the update to finish or roll back, then retry. If the background service is stopped, run \`${APP_CLI_COMMAND} service restart\` to let the update finish.`;

export class ServiceUpdateInProgressError extends Schema.TaggedError<ServiceUpdateInProgressError>()(
  "ServiceUpdateInProgressError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return `The ${APP_NAME} background service for ${this.baseDir} is updating. If the update rolls back, a change made now would be lost, so nothing was changed. ${RETRY_HINT}`;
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

export type ServiceUpdateError = ServiceUpdateInProgressError | ServiceUpdateStartedError;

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
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = path.dirname(serverRuntimeStatePath);
      // The service only runs on `userdata`; a dev server's state has no launcher.
      if (path.basename(stateDir) !== "userdata") return yield* change;
      const baseDir = path.dirname(stateDir);
      const readUpdate = fs.readFileString(path.join(baseDir, "runtime", SERVICE_STATE_FILE)).pipe(
        Effect.map(serviceStateUpdateOf),
        Effect.orElseSucceed(() => undefined),
      );

      const before = yield* readUpdate;
      if (before?.pending) return yield* new ServiceUpdateInProgressError({ baseDir });
      const result = yield* change;
      const after = yield* readUpdate;
      if (after !== undefined && after.id !== before?.id) {
        return yield* new ServiceUpdateStartedError({ baseDir });
      }
      return result;
    });
