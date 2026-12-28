import { describe, expect, it } from "vite-plus/test";

import { formatFileChangeLine, labelNamesFile } from "./V2ItemInspector.logic";

describe("labelNamesFile", () => {
  it.each([
    ["src/app.ts", "/repo/src/app.ts", true],
    ["src/app.ts", "C:\\repo\\src\\app.ts", true],
    ["app.ts", "/repo/src/my-app.ts", false],
    ["Create src/app.ts", "/repo/src/app.ts", true],
    ["src/app.ts +2 more", "/repo/src/app.ts", true],
    ["Edited 2 files", "/repo/src/app.ts", false],
    ["", "/repo/src/app.ts", false],
  ])("reads label %j against %j as %j", (label, filePath, expected) => {
    expect(labelNamesFile(label, filePath)).toBe(expected);
  });
});

it("names both sides of a renamed file relative to the workspace", () => {
  expect(
    formatFileChangeLine(
      { operation: "update", path: "/repo/src/new-name.ts", oldPath: "/repo/src/old-name.ts" },
      "/repo",
    ),
  ).toBe("update repo/src/old-name.ts → repo/src/new-name.ts");
});
