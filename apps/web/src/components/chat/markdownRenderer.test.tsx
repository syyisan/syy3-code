import type { Nodes } from "hast";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { authoredMarkdownLinkSource, createMarkdownRenderer } from "./markdownRenderer";

// Visible in the markup, so every URL attribute must pass through it.
const urlTransform = (url: string) => `${url}#seen`;

describe("createMarkdownRenderer", () => {
  const renderer = createMarkdownRenderer({
    markdown: { math: false, breaks: false, escapeHtml: false, insights: false, extensions: {} },
    components: {},
    urlTransform,
  });
  const render = (text: string) => renderer.element(renderer.parse(text));
  const renderAndRemember = (text: string) => {
    const entry = renderer.parse(text);
    renderer.remember(entry);
    return renderer.element(entry);
  };

  it("passes every URL attribute through the transform", () => {
    const html = renderToStaticMarkup(
      render('![shot](./shot.png) and [a link](https://example.com "t") and <img src="b.png">'),
    );
    expect(html).toContain('src="./shot.png#seen"');
    expect(html).toContain('href="https://example.com#seen"');
    expect(html).toContain('src="b.png#seen"');
  });

  it("reuses a remembered message's element", () => {
    const element = renderAndRemember("# Title\n\nText with `code` and **bold**.");
    expect(render("# Title\n\nText with `code` and **bold**.")).toBe(element);
  });

  it("keeps cached messages when one far larger than the cache is rendered", () => {
    const element = renderAndRemember("Kept *message*");
    renderAndRemember("x".repeat(600_000));
    expect(render("Kept *message*")).toBe(element);
  });
});

describe("streamed parses", () => {
  const create = () =>
    createMarkdownRenderer({
      markdown: { math: true, breaks: false, escapeHtml: false, insights: true, extensions: {} },
      components: {},
      urlTransform: (url) => url,
    });
  type Renderer = ReturnType<typeof create>;
  const stream = (renderer: Renderer, text: string) => {
    const entry = renderer.parse(text);
    renderer.retain(text, entry);
    return entry.tree;
  };
  const linkSources = (node: Nodes): string[] => {
    const below = "children" in node ? node.children.flatMap(linkSources) : [];
    return node.type === "element" && node.tagName === "a"
      ? [authoredMarkdownLinkSource(node), ...below]
      : below;
  };

  it.each([
    ["a code fence", "Intro\n\n```ts\nconst a = `1`;\n\n[x](y)\n```\n\nAfter **it**.\n"],
    ["a fence in a list", "- one\n\n  ~~~\n  code\n  ~~~\n\n- two\n"],
    ["a table", "| a | b |\n| - | :-: |\n| 1 | `2` |\n| [x](y) | **z** |\n\nAfter\n"],
    ["links", "See [docs](https://a.test/x_(y)) and [f](src/a.ts:3), <https://b.test>.\n"],
    ["a late link definition", "Use [ref] and [other][ref].\n\nMore.\n\n[ref]: src/a.ts\n"],
    ["footnotes", "One[^a] two[^b].\n\n[^b]: Second [x](y).\n\nMiddle.\n\n[^a]: First.\n"],
    ["math", "Cost $x_1$ and\n\n$$\n\\frac{a}{b}\n$$\n\nthen \\(y^2\\).\n"],
    ["repeated and setext headings", "# Same\n\nText\n\n# Same\n\nTitle\n---\n\nEnd\n"],
    ["a list that turns loose", "1. one\n2. two\n\n3. three\n   - [x] done\n   - [ ] todo\n"],
    ["raw HTML", "<details><summary>S</summary>\n\nIn **it**\n\n</details>\n\n<b>x</b> out\n"],
    ["an insight", "★ Insight ─────\n[a](b) point\n─────\n\n> [!NOTE]\n> Careful\n"],
  ])("match a parse of the whole text at every step of %s", (_, text) => {
    const renderer = create();
    for (let end = 1; end <= text.length; end += 1) {
      const shown = text.slice(0, end);
      const streamed = stream(renderer, shown);
      const whole = create().parse(shown).tree;
      expect(streamed, shown).toEqual(whole);
      expect(linkSources(streamed), shown).toEqual(linkSources(whole));
    }
  });

  it("share the nodes that did not change and replace the ones that did", () => {
    const renderer = create();
    const before = stream(renderer, "First [a](b)[^1]\n\n- one\n- two");
    const after = stream(renderer, "First [a](b)[^1]\n\n- one\n- two more");
    expect(after.children[0]).toBe(before.children[0]);
    const [listBefore, listAfter] = [before, after].map((tree) =>
      tree.children.find((node) => node.type === "element" && node.tagName === "ul")!,
    );
    expect(listAfter).not.toBe(listBefore);
    expect(listAfter).toEqual(
      create()
        .parse("First [a](b)[^1]\n\n- one\n- two more")
        .tree.children.find((node) => node.type === "element" && node.tagName === "ul"),
    );
  });

  it("start over when earlier text is rewritten", () => {
    const renderer = create();
    const before = stream(renderer, "See [a](one.ts)\n\nRest");
    const rewritten = "See [b](two.ts)\n\nRest and more";
    const after = stream(renderer, rewritten);
    expect(after.children[0]).not.toBe(before.children[0]);
    expect(after).toEqual(create().parse(rewritten).tree);
    expect(linkSources(after)).toEqual(["[b](two.ts)"]);
  });

  it("keep two replies that stream at the same time apart", () => {
    const renderer = create();
    const first = "Shared start\n\nfirst [a](b) reply grows";
    const second = "Shared start\n\nsecond [c](d) reply grows";
    for (let end = 1; end <= second.length; end += 1) {
      for (const text of [first, second]) {
        const shown = text.slice(0, end);
        expect(stream(renderer, shown), shown).toEqual(create().parse(shown).tree);
      }
    }
  });

  it("are dropped once the reply unmounts", () => {
    const renderer = create();
    const entry = renderer.parse("Gone");
    renderer.retain("Gone", entry);
    renderer.release(renderer.parse("Gone"));
    expect(renderer.parse("Gone")).not.toBe(entry);
  });
});
