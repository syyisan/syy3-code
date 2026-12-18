// @effect-diagnostics nodeBuiltinImport:off -- test fixtures locate the host's sh.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "../HostProcess.ts";

/** The sh that Git for Windows ships, for fixtures written as sh scripts. Undefined elsewhere. */
export const windowsSh =
  HostProcess.Platform.defaultValue() === "win32"
    ? `${NodeChildProcess.execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim()}/../../../bin/sh.exe`
    : undefined;
