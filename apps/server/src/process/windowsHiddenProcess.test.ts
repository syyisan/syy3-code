// @effect-diagnostics nodeBuiltinImport:off - A real parent process has to end for its child to outlive it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import {
  quoteWindowsArgument,
  startWindowsHiddenProcess,
  windowsEnvironmentBlock,
} from "./windowsHiddenProcess.ts";

it.each([
  ["install", "install"],
  ["", '""'],
  ["a b", '"a b"'],
  ["C:\\dir\\", "C:\\dir\\"],
  ["C:\\a dir\\", '"C:\\a dir\\\\"'],
  ['q"x', '"q\\"x"'],
  ['q\\"x', '"q\\\\\\"x"'],
])("quotes %j for a Windows command line", (argument, quoted) => {
  expect(quoteWindowsArgument(argument)).toBe(quoted);
});

it("writes a sorted environment without unset names or case duplicates", () => {
  const block = windowsEnvironmentBlock({ b: "2", PATH: "x", Path: "y", A: "é", GONE: undefined });
  expect(block.toString("utf16le")).toBe("A=é\0b=2\0PATH=x\0\0");
});

it("keeps the program it started when cleaning up after it fails", () => {
  let created = 0;
  const load = (({ funcName, paramsValue }: { funcName: string; paramsValue: Array<unknown> }) => {
    if (/^(?:TerminateProcess|CloseHandle|LocalFree)$/.test(funcName)) throw new Error(funcName);
    if (funcName === "CreateProcessW") {
      const started = paramsValue.at(-1) as Buffer;
      started.writeBigInt64LE(100n, 0);
      started.writeUInt32LE((created += 1), 16);
    }
    if (funcName === "GetExitCodeProcess") (paramsValue[1] as Buffer).writeUInt32LE(5);
    if (funcName === "WaitForSingleObject") return 0;
    return /^(?:CreateFileW|LocalAlloc)$/.test(funcName) ? 8n : 1;
  }) as unknown as typeof import("ffi-rs").load;
  const program = startWindowsHiddenProcess(
    { file: "C:\\tool.exe", commandLine: "", env: {}, stdout: "out", stderr: "err" },
    () => ({ DataType: {} as typeof import("ffi-rs").DataType, load, open: () => {} }),
  );
  expect([created, program.pid, program.poll(), program.poll()]).toEqual([2, 2, 5, 5]);
});

it.skipIf(HostProcess.Platform.defaultValue() !== "win32").each([
  { name: "ends", stop: undefined },
  // How the desktop app stops its server.
  { name: "is stopped with its process tree", stop: ["/T", "/F"] },
])("starts a process that finishes after the one that started it $name", async ({ stop }) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hidden-process-"));
  try {
    const [stdout, stderr] = ["stdout", "stderr"].map((name) => {
      const file = NodePath.join(directory, name);
      NodeFS.writeFileSync(file, "");
      return file;
    });
    const child = `const parent = Number(process.argv[1]);
        const wait = setInterval(() => {
          try { process.kill(parent, 0); } catch { clearInterval(wait); console.log("finished"); }
        }, 20);`;
    const parent = `import { quoteWindowsArgument, startWindowsHiddenProcess } from ${JSON.stringify(new URL("./windowsHiddenProcess.ts", import.meta.url).href)};
        startWindowsHiddenProcess({
          file: process.execPath,
          commandLine: ["-e", ${JSON.stringify(child)}, String(process.pid)].map(quoteWindowsArgument).join(" "),
          env: process.env, stdout: ${JSON.stringify(stdout)}, stderr: ${JSON.stringify(stderr)},
        });
        ${stop ? 'console.log("started"); setInterval(() => {}, 1000);' : ""}`;
    const server = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", parent], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ended = new Promise((resolve) => server.once("exit", resolve));
    if (stop) {
      await new Promise((resolve) => server.stdout.once("data", resolve));
      NodeChildProcess.execFileSync(windowsSystem32Path(process.env, "taskkill.exe"), [
        "/pid",
        String(server.pid),
        ...stop,
      ]);
    }
    await ended;
    await vi.waitFor(() => expect(NodeFS.readFileSync(stdout!, "utf8")).toBe("finished\n"), 10_000);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
  }
});
