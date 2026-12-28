// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A worker reads this before any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { windowsProcessStart } from "./windowsJob.ts";

const platform = HostProcess.Platform.defaultValue();
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// A record without a start time to compare stops counting before its PID is likely reused.
const UNIDENTIFIED_PROCESS_MAX_MS = 60 * 60_000;

/** When a live process started, which tells it from a later one with its PID; `null` if unknown. */
export const processStart = async (
  pid: number,
  os = platform,
  windowsStart = windowsProcessStart,
): Promise<string | null | undefined> => {
  if (os === "linux") {
    try {
      const boot = await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8");
      const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
      // The name in parentheses can hold spaces; the state follows it, then 18 fields to the start.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" ? undefined : `${boot.trim()}:${fields[19]}`;
    } catch (cause) {
      return ["ENOENT", "ESRCH"].includes((cause as { code?: string }).code ?? "")
        ? undefined
        : null;
    }
  }
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if ((cause as { code?: unknown }).code === "ESRCH") return undefined;
  }
  if (os === "win32") return windowsStart(pid);
  return await execFile("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).then(
    ({ stdout }) => stdout.trim() || undefined,
    () => null,
  );
};

/** Whether the process that `file` records still runs, and not a later one with its PID. */
export const recordedProcessRuns = async (
  recorded: { readonly pid: number; readonly start: string | null },
  file: string,
) => {
  if (!(recorded.pid > 1)) return false;
  const started = await processStart(recorded.pid);
  if (started === undefined) return false;
  if (started !== null && recorded.start !== null) return started === recorded.start;
  return Date.now() - (await NodeFSP.stat(file)).mtimeMs < UNIDENTIFIED_PROCESS_MAX_MS;
};
