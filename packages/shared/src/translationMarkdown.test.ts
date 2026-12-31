import { describe, expect, it } from "vite-plus/test";

import { planTranslation } from "./translationMarkdown.ts";

/** A stand-in translator: every run of letters outside placeholders becomes the word 訳. */
const fake = (unit: string) =>
  unit
    .split(/(⟦\d+⟧)/)
    .map((part) => (/^⟦/.test(part) ? part : part.replace(/\p{L}+(?:[ '’]\p{L}+)*/gu, "訳")))
    .join("");

const translate = (source: string, format: "plain" | "markdown" = "markdown") => {
  const plan = planTranslation(source, format);
  return plan.apply(plan.units.map(fake));
};

describe("planTranslation", () => {
  it.each([
    ["inline code", "Run `npm test` first.", "訳 `npm test` 訳."],
    [
      "a link keeps its target",
      "See [the docs](https://a.example/x) now",
      "訳 [訳](https://a.example/x) 訳",
    ],
    [
      "a reference link",
      "See [the docs][d] now\n\n[d]: https://a.example",
      "訳 [訳][d] 訳\n\n[d]: https://a.example",
    ],
    [
      "an image",
      "Before ![shot](https://a.example/i.png) after",
      "訳 ![shot](https://a.example/i.png) 訳",
    ],
    ["a bare URL", "Open https://a.example/x now", "訳 https://a.example/x 訳"],
    [
      "references and mentions",
      "Fixes #123 and acme/app#4 by @octo-cat",
      "訳 #123 訳 acme/app#4 訳 @octo-cat",
    ],
    [
      "commits, issue keys, flags",
      "Since 1a2b3c4d ABC-12 needs --force",
      "訳 1a2b3c4d ABC-12 訳 --force",
    ],
    [
      "file names and identifiers",
      "Rename src/a/b.ts and user_id in getName()",
      "訳 src/a/b.ts 訳 user_id 訳 getName()",
    ],
    ["words joined by a slash", "Use and/or here", "訳/訳"],
    ["a checklist", "- [ ] Write tests\n- [x] Ship it", "- [ ] 訳\n- [x] 訳"],
    [
      "a table",
      "| Name | Use |\n| :--- | ---: |\n| `a|b` c | Some words |".replace("a|b", "ab"),
      "| 訳 | 訳 |\n| :--- | ---: |\n| `ab` c | 訳 |",
    ],
    ["a quote over two lines", "> First line\n> second line", "> 訳\n> 訳"],
    ["a list item over two lines", "1. First line\n   second line\n2. Next", "1. 訳\n   訳\n2. 訳"],
    ["an alert", "> [!NOTE]\n> Mind this", "> [!NOTE]\n> 訳"],
    ["emphasis", "This is **very important** here", "訳 **訳** 訳"],
    [
      "raw HTML around text",
      "<details>\n<summary>More</summary>\n\nHidden words\n\n</details>",
      "<details>\n<summary>More</summary>\n\n訳\n\n</details>",
    ],
    ["inline tags", "Press <kbd>Ctrl</kbd> now", "訳 <kbd>訳</kbd> 訳"],
    [
      "a suggestion block",
      "Try this:\n\n```suggestion\nconst a = 1;\n```\n",
      "訳:\n\n```suggestion\nconst a = 1;\n```\n",
    ],
    ["CRLF", "First words\r\n\r\nSecond words", "訳\r\n\r\n訳"],
  ])("keeps %s", (_name, source, expected) => {
    expect(translate(source)).toEqual({ text: expected, complete: true });
  });

  it("offers nothing to translate in code, links, and references alone", () => {
    expect(
      planTranslation("```\nsome code\n```\n\nhttps://a.example #12", "markdown").units,
    ).toEqual([]);
  });

  it("keeps a URL apart from letters that would join it", () => {
    const plan = planTranslation("Open https://a.example/x now", "markdown");
    expect(plan.apply(["今⟦1⟧を開く"])?.text).toBe("今 https://a.example/x を開く");
  });

  it("follows the answer's word order", () => {
    const plan = planTranslation("Run `a` before [the docs](https://a.example)", "markdown");
    expect(plan.apply(["⟦2⟧文書⟦3⟧の前に⟦1⟧"])?.text).toBe("[文書](https://a.example)の前に`a`");
  });

  it.each([
    ["drops a placeholder", "実行"],
    ["repeats a placeholder", "⟦1⟧ ⟦1⟧ ⟦2⟧文書⟦3⟧"],
    ["invents a placeholder", "⟦1⟧ ⟦2⟧文書⟦3⟧ ⟦4⟧"],
    ["closes a link before it opens", "⟦1⟧ ⟦3⟧文書⟦2⟧"],
    ["adds a link", "⟦1⟧ ⟦2⟧文書⟦3⟧ [ここ](https://evil.example)"],
    ["adds a bare URL", "⟦1⟧ ⟦2⟧文書⟦3⟧ https://evil.example"],
    ["adds an image", "⟦1⟧ ⟦2⟧文書⟦3⟧ ![x](https://evil.example/p.png)"],
    ["adds a tag", "⟦1⟧ ⟦2⟧文書⟦3⟧ <img src=x>"],
    ["adds code", "⟦1⟧ ⟦2⟧文書⟦3⟧ `rm -rf`"],
    ["adds a mention", "⟦1⟧ ⟦2⟧文書⟦3⟧ @admin"],
    ["adds a team mention", "⟦1⟧ ⟦2⟧文書⟦3⟧ @org/team"],
    ["adds an issue reference", "⟦1⟧ ⟦2⟧文書⟦3⟧ #999"],
    ["adds a cross-repo reference", "⟦1⟧ ⟦2⟧文書⟦3⟧ owner/other#42"],
    ["is empty", " "],
  ])("keeps the original when an answer %s", (_name, answer) => {
    const plan = planTranslation(
      "Run `a` then [docs](https://a.example)\n\nMore words",
      "markdown",
    );
    expect(plan.apply([answer, "続き"])).toEqual({
      text: "Run `a` then [docs](https://a.example)\n\n続き",
      complete: false,
    });
  });

  it("does not let an answer alter mentions or add them in plain titles", () => {
    const md = planTranslation("Please ask @alice about this issue.", "markdown", "ja");
    expect(md.apply(["これについて ⟦1⟧-evil に聞いてください。"])).toBeNull();
    expect(md.apply(["これについて ⟦1⟧/team に聞いてください。"])).toBeNull();
    expect(md.apply(["これについて ⟦1⟧ に聞いてください。"])?.text).toBe(
      "これについて @alice に聞いてください。",
    );
    const title = planTranslation("Fix crash in #12", "plain", "ja");
    expect(title.apply(["@admin ⟦1⟧ のクラッシュを修正"])).toBeNull();
    expect(title.apply(["⟦1⟧ と #99 のクラッシュを修正"])).toBeNull();
  });

  it("does not let an answer move an image into or between links", () => {
    const outside = planTranslation(
      "See [click here](https://a.example) and ![shot](https://b.example/i.png) now.",
      "markdown",
      "ja",
    );
    expect(outside.apply(["今 ⟦1⟧⟦3⟧ここ⟦2⟧ を見てください。"])).toBeNull();

    const between = planTranslation(
      "See [good ![icon](https://a.example/i.png)](https://a.example) and [other](https://b.example).",
      "markdown",
      "ja",
    );
    expect(between.apply(["⟦1⟧良い⟦3⟧ と ⟦4⟧⟦2⟧他⟦5⟧。"])).toBeNull();
  });

  it("does not let two links trade targets", () => {
    const plan = planTranslation(
      "[one](https://a.example) or [two](https://b.example)",
      "markdown",
    );
    expect(plan.apply(["⟦1⟧一⟦4⟧か⟦3⟧二⟦2⟧"])).toBeNull();
  });

  it("keeps prose that would start another block as prose", () => {
    const plan = planTranslation("Some words\nmore words", "markdown");
    expect(plan.apply(["# 見出し\n1. 番号\n- 項目"])?.text).toBe("\\# 見出し\n1\\. 番号\n\\- 項目");
  });

  it("keeps a table cell in its cell", () => {
    const plan = planTranslation("| A word | B word |\n| - | - |\n| c word | d word |", "markdown");
    expect(plan.apply(["甲|乙\n丙", null, "[c](https://evil.example)", null])?.text).toBe(
      "| 甲\\|乙 丙 | B word |\n| - | - |\n| c word | d word |",
    );
  });

  it("translates numbered headings and table cells without misreading them as lists", () => {
    const heading = planTranslation("## 1. Overview of the change", "markdown", "ja");
    expect(heading.apply(["1. 変更の概要"])).toEqual({
      text: "## 1. 変更の概要",
      complete: true,
    });
    const table = planTranslation(
      "| Step | Result |\n| - | - |\n| 1. Open page | Works |",
      "markdown",
      "ja",
    );
    expect(table.apply(["手順", "結果", "1. ページを開く", "動く"])).toEqual({
      text: "| 手順 | 結果 |\n| - | - |\n| 1. ページを開く | 動く |",
      complete: true,
    });
  });

  it("treats a title as plain text", () => {
    expect(translate("Fix `run` crash in #12", "plain")).toEqual({
      text: "訳 `訳` 訳 #12",
      complete: true,
    });
  });

  it("returns null when nothing usable came back", () => {
    expect(planTranslation("Some words", "markdown").apply([null])).toBeNull();
  });

  it("survives deep nesting and long runs", () => {
    expect(translate(`${"> ".repeat(500)}deep words`)?.complete).toBe(true);
    expect(planTranslation("a/".repeat(20_000), "markdown").units.length).toBeLessThan(2);
    expect(planTranslation("$a".repeat(20_000), "markdown").units.length).toBeLessThan(2);
    expect(
      planTranslation(`${"a_".repeat(50)}${"a".repeat(105)}`, "plain").units.length,
    ).toBeLessThan(2);
    expect(() => planTranslation(`${"> ".repeat(4_000)}hello，world`, "markdown")).not.toThrow();
    expect(() => planTranslation(`${"> ".repeat(8_000)}hello world`, "markdown")).not.toThrow();
    const giant = planTranslation("Hello world", "markdown", "ja");
    expect(giant.apply(["訳".repeat(20_000)])).toBeNull();
  });

  it("refuses an answer that repeats a passage clearly in another language", () => {
    const chinese = "每次打开对话框都会新增一个监听器，关闭以后也不会移除。";
    const plan = planTranslation(
      `## Problem\n\n${chinese}\n\nVisual Studio Code`,
      "markdown",
      "ja",
    );
    expect(plan.apply(["問題", ` ${chinese}`, "Visual Studio Code"])).toEqual({
      text: `## 問題\n\n${chinese}\n\nVisual Studio Code`,
      complete: false,
    });
    // Too short to tell, or a name: keeping it may be right.
    expect(plan.accepts(0, "Problem")).toBe(true);
    expect(plan.accepts(2, "Visual Studio Code")).toBe(true);
    expect(plan.accepts(1, "ダイアログを開くたびにリスナーが増えます。")).toBe(true);
    const own = "この変更は、サーバーの再起動中も接続を保ちます。";
    expect(planTranslation(own, "markdown", "ja").accepts(0, own)).toBe(true);
  });
});
