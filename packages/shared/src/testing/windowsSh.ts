// @effect-diagnostics nodeBuiltinImport:off -- test fixtures locate the host's sh.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "../HostProcess.ts";

const findWindowsSh = () => {
  let execPath: string;
  try {
    execPath = NodeChildProcess.execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
  // Git for Windows keeps sh in bin; MinGit has only usr/bin.
  const root = NodePath.resolve(execPath, "../../..");
  return ["bin/sh.exe", "usr/bin/sh.exe"]
    .map((relative) => `${root.replace(/\\/g, "/")}/${relative}`)
    .find((candidate) => NodeFS.existsSync(candidate));
};

/**
 * The sh that Git for Windows ships, for fixtures written as sh scripts. Undefined elsewhere, and
 * when git or its sh is missing, so importing this never throws.
 */
export const windowsSh =
  HostProcess.Platform.defaultValue() === "win32" ? findWindowsSh() : undefined;
