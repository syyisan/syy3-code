import { expect, it } from "vite-plus/test";

import { markdownFileCopyPaths } from "./markdownFileHostPath";

it("copies the path of the file it found, not the one the message guessed", () => {
  const meta = {
    filePath: "/repo/notes.md",
    targetPath: "/repo/notes.md:3",
    line: 3,
  } as Parameters<typeof markdownFileCopyPaths>[0];
  const copy = (absolutePath: string) =>
    markdownFileCopyPaths(meta, { absolutePath, matched: true }, "/repo").relativePath;
  expect(copy("/repo/docs/notes.md")).toBe("docs/notes.md:3");
  expect(copy("/other/notes.md")).toBe("/other/notes.md:3");
});
