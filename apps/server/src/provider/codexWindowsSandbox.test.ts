import { describe, expect, it } from "vite-plus/test";

import { isWindowsSandboxSetupFailure, windowsSandboxSetup } from "./codexWindowsSandbox.ts";

const failure =
  "Failed to create unified exec process: helper_unknown_error: setup refresh had errors";

describe("isWindowsSandboxSetupFailure", () => {
  it.each([
    { name: "Codex's own failure", exitCode: -1, aggregatedOutput: failure, expected: true },
    { name: "a command that printed it", exitCode: 1, aggregatedOutput: failure, expected: false },
    {
      name: "output that only contains it",
      exitCode: -1,
      aggregatedOutput: `log:\n${failure}\nmore`,
      expected: false,
    },
    {
      name: "another sandbox failure",
      exitCode: -1,
      aggregatedOutput:
        "Failed to create unified exec process: orchestrator_helper_exit_nonzero: setup helper exited with status Some(1)",
      expected: false,
    },
  ])("$name: $expected", ({ exitCode, aggregatedOutput, expected }) => {
    expect(isWindowsSandboxSetupFailure({ status: "failed", exitCode, aggregatedOutput })).toBe(
      expected,
    );
  });
});

describe("windowsSandboxSetup", () => {
  it.each([
    ["C:\\work\\my project\\", 'takeown /F "C:\\work\\my project" /R /SKIPSL'],
    ["C:\\", undefined],
    ["C:\\work\\$env", undefined],
  ])("offers a command for %s only when it is safe to paste", (folder, command) => {
    expect(windowsSandboxSetup(folder).takeOwnershipCommand).toBe(command);
  });
});
