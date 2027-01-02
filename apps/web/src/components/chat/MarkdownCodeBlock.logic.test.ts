import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "../../markdown/wordsHast";
import {
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  isClosedCodeFence,
} from "./MarkdownCodeBlock.logic";

describe("extractFenceTitle", () => {
  it.each([
    ['title="   " app.ts', "app.ts"],
    ["title=' ' file=src/main.ts", "src/main.ts"],
    ['title="" app.ts', "app.ts"],
    ['title="My file"', "My file"],
    ["./src/index.ts", "./src/index.ts"],
    ["../../package.json", "../../package.json"],
    ["/home/me/app/src/index.ts", "/home/me/app/src/index.ts"],
    ["/Users/me/app/package.json {1,3}", "/Users/me/app/package.json"],
    ["src/日本語.ts", "src/日本語.ts"],
    ["docs/cafe\u0301.md", "docs/cafe\u0301.md"],
    [".gitignore", ".gitignore"],
    ["./.npmrc {2}", "./.npmrc"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    [".NET app.cs", "app.cs"],
    ["(auth)/[slug]/page.tsx", "(auth)/[slug]/page.tsx"],
    ["[[...slug]].tsx", "[[...slug]].tsx"],
    ["+page.svelte", "+page.svelte"],
    ["$postId.tsx", "$postId.tsx"],
    ["(Next.js 15) [Node.js 22] +1.5 $1.5M app/page.tsx", "app/page.tsx"],
    ["... metadata", null],
    ["C:\\repo\\src\\App.tsx {1,3}", "C:\\repo\\src\\App.tsx"],
    ["~/.zshrc", "~/.zshrc"],
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});

describe("extractPreCodeMeta", () => {
  it("keeps a Windows path whose separators Markdown reads as escapes", () => {
    const source = ["```ini C:\\repo\\.env", "A=1", "```"].join("\n");
    const pre = {
      position: { start: { line: 1, column: 1, offset: 0 }, end: { line: 3, column: 4 } },
      children: [
        { type: "element", tagName: "code", properties: { dataCodeMeta: "C:\\repo.env" } },
      ],
    };
    expect(extractPreCodeMeta(pre, source)).toBe("C:\\repo\\.env");
  });

  it.each([
    ['title="C:\\repo\\.env"', 'title="C:\\repo.env"'],
    ["C:\\_work\\_temp\\.env", "C:_work_temp.env"],
    ['title="C:\\My Files\\_notes\\.env"', 'title="C:\\My Files_notes.env"'],
  ])("keeps the backslashes of %s", (written, parsed) => {
    const source = ["```ini " + written, "A=1", "```"].join("\n");
    const pre = {
      position: { start: { line: 1, column: 1, offset: 0 }, end: { line: 3, column: 4 } },
      children: [{ type: "element", tagName: "code", properties: { dataCodeMeta: parsed } }],
    };
    expect(extractPreCodeMeta(pre, source)).toBe(written);
  });
});

describe("isClosedCodeFence", () => {
  it.each(["\n", "\r\n", "\r"])("tells closed from unclosed fences with %j line endings", (eol) => {
    for (const closed of [false, true]) {
      const source = ["```sh", "echo hi", ...(closed ? ["```"] : [])].join(eol);
      const [pre] = markdownTree(source).children;
      const code = pre?.type === "element" ? pre.children[0] : undefined;
      const content = code?.type === "element" ? code.children[0] : undefined;
      if (pre?.type !== "element" || content?.type !== "text") {
        throw new Error("Expected a parsed code block");
      }
      expect(isClosedCodeFence(pre, source, content.value)).toBe(closed);
    }
  });
});

describe("isClosedCodeFence in a blockquote", () => {
  const quotedPre = (source: string) => {
    const quote = markdownTree(source).children.find(
      (child) => child.type === "element" && child.tagName === "blockquote",
    );
    const quoted =
      quote?.type === "element" ? quote.children.find((c) => c.type === "element") : undefined;
    const code = quoted?.type === "element" ? quoted.children[0] : undefined;
    const content = code?.type === "element" ? code.children[0] : undefined;
    if (quoted?.type !== "element" || content?.type !== "text") {
      throw new Error("Expected a quoted code block");
    }
    return isClosedCodeFence(quoted, source, content.value);
  };
  const body = ["> ```mermaid", "> graph TD", ">   A --> B"];

  it("does not treat the next outer fence opener as the quote's closer", () => {
    expect(quotedPre([...body, "```"].join("\n"))).toBe(false);
    expect(quotedPre([...body, "```text"].join("\n"))).toBe(false);
  });

  it("recognizes a genuine quoted closing fence", () => {
    expect(quotedPre([...body, "> ```"].join("\n"))).toBe(true);
  });
});

it.each([
  ["language-Mermaid", "mermaid"],
  ["language-Bash", "bash"],
  ["language-GitIgnore", "ini"],
])("reads the fence language of %s in any case", (className, language) => {
  expect(extractFenceLanguage(className)).toBe(language);
});
