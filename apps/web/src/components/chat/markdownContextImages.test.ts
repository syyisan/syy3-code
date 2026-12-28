import type { Element } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import { placedContextImageIds } from "./markdownContextImages";
import { USER_MESSAGE_MARKDOWN } from "./TimelineUserMessageRow.logic";

const reference = (id: string) => `![${id}.png](t3-context://v1/image/${id})`;
const parse = (markdown: string) =>
  wordsHast(markdown, {
    math: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: USER_MESSAGE_MARKDOWN,
  });

describe("groupContextImages", () => {
  it.each([
    ["a paragraph", `see ${reference("a")} and\n${reference("b")}`, ["a", "b"]],
    ["a list item", `- one ${reference("a")}\n- two`, ["a"]],
    [
      "only the first of a repeat",
      `${reference("a")} ${reference("a")}\n\n${reference("a")}`,
      ["a"],
    ],
    ["a heading", `# ${reference("a")}`, []],
    ["a quote", `> - ${reference("a")}`, []],
    ["a table", `| a |\n| - |\n| ${reference("a")} |`, []],
    ["a link", `[${reference("a")}](https://example.com)`, []],
    ["emphasis", `**see ${reference("a")}**`, []],
    ["code", `\`${reference("a")}\``, []],
    ["the paragraph after a heading's chip", `# ${reference("a")}\n\n${reference("a")}`, ["a"]],
  ])("places images in %s", (_where, markdown, placed) => {
    expect(placedContextImageIds(parse(markdown))).toEqual(placed);
  });

  it("groups neighbours with the breaks around them", () => {
    const [paragraph] = parse(`x\n${reference("a")} ${reference("b")}\ny`).children as Element[];
    const groups = paragraph!.children.filter(
      (child): child is Element => child.type === "element" && child.tagName === "span",
    );
    expect(groups).toHaveLength(1);
    expect(
      groups[0]!.children.flatMap((child) => (child.type === "element" ? [child.tagName] : [])),
    ).toEqual(["img", "img", "br"]);
  });
});
