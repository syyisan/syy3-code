import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as ServerConfig from "../config.ts";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const SCRIPT_NAME = "t3-browser";

/** Whether `value` is the script of this or another server, as a nested server inherits it. */
export const isTerminalBrowserCommand = (value: string) => value.endsWith(`/bin/${SCRIPT_NAME}`);

/**
 * Writes the script integrated terminals get as BROWSER: it runs `t3 browser open` against this
 * server. None on Windows, where a `.cmd` script re-parses the `&` in URLs; on macOS, where tools
 * hand BROWSER to `open -a` as an app name; or when the path has a character that tools reading
 * BROWSER treat specially: they shell-split it, split it at `:` and fill in `%s`.
 */
export const writeTerminalBrowserCommand = Effect.fn("terminal.writeBrowserCommand")(function* (
  config: Pick<ServerConfig.ServerConfig["Service"], "baseDir" | "stateDir" | "devUrl">,
) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32" || platform === "darwin") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scriptPath = path.join(config.stateDir, "bin", SCRIPT_NAME);
  if (!/^[\p{L}\p{M}\p{N}/._@+-]+$/u.test(scriptPath)) return undefined;
  // `--base-dir` always resolves to userdata, so a dev server's state is found by its dev URL.
  const location =
    config.stateDir === path.join(config.baseDir, "userdata")
      ? ["--base-dir", config.baseDir]
      : config.devUrl === undefined
        ? []
        : ["--dev-url", config.devUrl.href];
  const invocation = yield* resolveSelfInvocation();
  const command = [
    invocation.command,
    ...selfInvocationArgs(invocation, ["browser", "open", ...location]),
  ]
    .map(quoteShell)
    .join(" ");
  yield* fs.makeDirectory(path.dirname(scriptPath), { recursive: true });
  yield* fs.writeFileString(scriptPath, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${command} "$@"\n`);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});
