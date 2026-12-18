import { describe, expect, it } from "vite-plus/test";

import { extractFenceTitle } from "./MarkdownCodeBlock.logic";

describe("extractFenceTitle", () => {
  it.each([
    ['title="   " app.ts', "app.ts"],
    ["title=' ' file=src/main.ts", "src/main.ts"],
    ['title="" app.ts', "app.ts"],
    ['title="My file"', "My file"],
    ["./src/index.ts", "./src/index.ts"],
    ["../../package.json", "../../package.json"],
    ["... metadata", null],
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});
