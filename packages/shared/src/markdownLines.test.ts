import { describe, expect, it } from "vite-plus/test";

import { visitMarkdownLines } from "./markdownLines.ts";

const codeLines = (text: string) => {
  const found: string[] = [];
  visitMarkdownLines(text, (line, start, code) => {
    expect(text.startsWith(line, start)).toBe(true);
    if (code) found.push(line);
  });
  return found;
};

describe("visitMarkdownLines", () => {
  it.each([
    ["a fence", "before\n```ts\na\\_b\n```\nafter", ["```ts", "a\\_b", "```"]],
    ["an open fence", "~~~\n部署\\_a\n", ["~~~", "部署\\_a"]],
    ["indented code", "text\n\n    a\\_b\n\nafter", ["    a\\_b"]],
    ["an indented line inside a paragraph", "text\n    a\\_b", []],
    ["a fence that ends with its list item", "- ```\n  a\nafter\\_b", ["- ```", "  a"]],
    ["a fence in a quote", "> ```\n> a\nafter", ["> ```", "> a"]],
    ["a span that looks like a fence", "```a``` b\\_c", []],
  ])("tells the code lines of %s", (_name, text, expected) => {
    expect(codeLines(text)).toEqual(expected);
  });

  it.each(["- ", "> ", "1. "])(
    "reads what is nested deeper than 100 levels of %j as text",
    (marker) => {
      const at = (depth: number) => codeLines(`${marker.repeat(depth)}***`).length;
      expect([at(99), at(100), at(20_000)]).toEqual([1, 0, 0]);
    },
  );
});
