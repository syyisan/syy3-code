import { describe, expect, it } from "vite-plus/test";

import { resolveAddProjectPath } from "./useAddProjectAtPath";

describe("resolveAddProjectPath", () => {
  it.each([
    {
      input: { rawCwd: "C:\\code\\app", platform: "Linux", currentProjectCwd: null },
      expected: {
        kind: "invalid",
        message: "Windows-style paths are only supported on Windows.",
      },
    },
    {
      input: { rawCwd: "./app", platform: "Linux", currentProjectCwd: null },
      expected: { kind: "invalid", message: "Relative paths require an active project." },
    },
    {
      input: { rawCwd: "../app", platform: "Linux", currentProjectCwd: "/home/me/web" },
      expected: { kind: "path", cwd: "/home/me/app" },
    },
    {
      input: { rawCwd: "  /home/me/app/ ", platform: "Linux", currentProjectCwd: null },
      expected: { kind: "path", cwd: "/home/me/app" },
    },
    {
      input: {
        rawCwd: "/home/me/アプリ ",
        platform: "Linux",
        currentProjectCwd: null,
        pathSource: "picked",
      } as const,
      expected: {
        kind: "invalid",
        message:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      },
    },
    {
      input: { rawCwd: "   ", platform: "Linux", currentProjectCwd: null },
      expected: { kind: "empty" },
    },
  ])("resolves $input.rawCwd", ({ input, expected }) => {
    expect(resolveAddProjectPath(input)).toEqual(expected);
  });
});
