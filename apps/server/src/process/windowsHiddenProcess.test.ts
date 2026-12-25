// @effect-diagnostics nodeBuiltinImport:off - A real parent process has to end for its child to outlive it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { quoteWindowsArgument, windowsEnvironmentBlock } from "./windowsHiddenProcess.ts";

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

it.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "starts a process that finishes after the one that started it",
  async () => {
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
        });`;
      NodeChildProcess.execFileSync(process.execPath, ["--input-type=module", "-e", parent]);
      await vi.waitFor(
        () => expect(NodeFS.readFileSync(stdout!, "utf8")).toBe("finished\n"),
        10_000,
      );
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);
