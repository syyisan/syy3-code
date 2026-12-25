import { APP_CLI_COMMAND, APP_HOME_DIR_NAME, APP_NAME } from "@t3tools/shared/appIdentity";
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { findUpstreamHome } from "@t3tools/shared/upstreamHome";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { plainError } from "./cli/plainError.ts";
import { resolveBaseDir } from "./os-jank.ts";

export class UpstreamHomeError extends Schema.TaggedError<UpstreamHomeError>()(
  "UpstreamHomeError",
  { baseDir: Schema.String, upstreamHome: Schema.String, ownHome: Schema.String },
) {
  readonly [plainError] = true;
  // Tells the desktop app that starting again cannot help.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;

  override get message(): string {
    return `${APP_NAME} cannot use ${this.baseDir} as its data folder: it leads to ${this.upstreamHome}, where T3 Code or M3 Code keeps its data. ${APP_NAME} would change that database so that the other app can no longer open it. Nothing was changed. Unset T3CODE_HOME, or set T3CODE_HOME or --base-dir to a folder of its own, such as ${this.ownHome}. To bring over your T3 Code conversations, then run \`${APP_CLI_COMMAND} import-history\`.`;
  }
}

/** Fails before anything is written when the data home is T3 Code's or M3 Code's own. */
export const refuseUpstreamHome = Effect.fn("refuseUpstreamHome")(function* (
  baseDir: string,
  stateDir: string,
) {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const upstreamHome = yield* Effect.sync(() =>
    findUpstreamHome({ baseDir, stateDir, homeDirectory, platform }),
  );
  if (upstreamHome === undefined) return;
  const path = yield* Path.Path;
  return yield* new UpstreamHomeError({
    baseDir,
    upstreamHome,
    ownHome: path.join(homeDirectory, APP_HOME_DIR_NAME),
  });
});

/** `resolveBaseDir` for a command that writes to the home without resolving the server config. */
export const resolveOwnBaseDir = Effect.fn("resolveOwnBaseDir")(function* (
  raw: string | undefined,
) {
  const baseDir = yield* resolveBaseDir(raw);
  yield* refuseUpstreamHome(baseDir, (yield* Path.Path).join(baseDir, "userdata"));
  return baseDir;
});
