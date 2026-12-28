import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import {
  pullRequestCommentPreview,
  pullRequestFootnoteExtensions,
  pullRequestMarkdownExtensions,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "./pullRequestMarkdown.logic";

function links(markdown: string) {
  const extensions = pullRequestMarkdownExtensions({
    provider: "github",
    url: "https://github.com/team/repo/pull/8",
  });
  const tree = wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions,
  });
  const found: Array<[string, unknown, unknown]> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a") {
        const label = child.children[0];
        found.push([
          label?.type === "text" ? label.value : "",
          child.properties.href,
          child.properties.dataPullRequestAutolink,
        ]);
      }
      visit(child);
    }
  };
  visit(tree);
  return found;
}

function renderFootnoteSegment(segment: ReturnType<typeof splitPullRequestBody>[number]) {
  if (segment.kind !== "markdown") return [];
  const tree = wordsHast(segment.text, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: segment.footnotes
      ? pullRequestFootnoteExtensions(undefined, segment.footnotes)
      : {},
  });
  const anchors: Array<[unknown, unknown]> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a") anchors.push([child.properties.id, child.properties.href]);
      visit(child);
    }
  };
  visit(tree);
  return anchors;
}

function renderFootnotes(segment: PullRequestBodySegment) {
  if (segment.kind !== "markdown") return { anchors: [], text: "" };
  const tree = wordsHast(segment.text, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: pullRequestFootnoteExtensions(undefined, segment.footnotes!),
  });
  const anchors: Array<[unknown, unknown]> = [];
  let text = "";
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type === "text") text += child.value;
      if (child.type !== "element") continue;
      if (child.tagName === "a") anchors.push([child.properties.id, child.properties.href]);
      visit(child);
    }
  };
  visit(tree);
  return { anchors, text };
}

describe("splitPullRequestBody", () => {
  it("numbers footnotes across lifted video once, from one trailing section", () => {
    const body = [
      "See[^a].",
      "https://example.com/demo.mp4",
      "    npm test",
      "Also[^b] and[^a] [docs](https://example.com).",
      "> [^a]: First note",
      "- [^b]: Second note",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", "omit-seeded"],
      ["markdown", "only"],
    ]);
    const rendered = segments.map(renderFootnotes);
    expect(rendered[0]!.anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(rendered[2]!.anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
      ["user-content-user-content-fnref-1-2", "#user-content-fn-1"],
      [undefined, "https://example.com"],
    ]);
    expect(rendered[2]!.text).toContain("npm test");
    expect(rendered[3]!.anchors.map(([, href]) => href)).toEqual([
      "#user-content-fnref-1",
      "#user-content-fnref-1-2",
      "#user-content-fnref-2",
    ]);
    expect(rendered[3]!.text).toContain("First note");
    expect(rendered[3]!.text).toContain("Second note");

    const after = segments[2];
    const offset =
      after?.kind === "markdown" ? after.sourceOffset + after.text.indexOf("Also") : -1;
    expect(offset).toBe(body.indexOf("Also"));
  });

  it.each([
    ["escaped opening bracket", "a\\[b"],
    ["escaped closing bracket", "a\\]b"],
    ["escaped trailing backslash", "a\\\\"],
  ])("keeps a footnote with an %s across lifted video", (_kind, label) => {
    const body = [
      `See[^${label}].`,
      "https://github.com/user-attachments/assets/a.mp4",
      `[^${label}]: note`,
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", undefined],
      ["markdown", "only"],
    ]);
    const render = (segment: (typeof segments)[number]) => {
      if (segment.kind !== "markdown") return { refs: [], text: "" };
      const tree = wordsHast(segment.text, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: segment.footnotes
          ? pullRequestFootnoteExtensions(undefined, segment.footnotes)
          : {},
      });
      const refs: Array<unknown> = [];
      let text = "";
      const visit = (node: Root | Element) => {
        for (const child of node.children) {
          if (child.type === "text") text += child.value;
          if (child.type !== "element") continue;
          if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
            refs.push(child.properties.href);
          }
          visit(child);
        }
      };
      visit(tree);
      return { refs, text };
    };
    expect(render(segments[0]!).refs).toEqual(["#user-content-fn-1"]);
    expect(render(segments[3]!).text).toContain("note");
  });

  it.each(["details", "div"])("leaves no stub notes in a <%s> that lifted video splits", (tag) => {
    const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
    const body = `<${tag}>\n\nInside[^1].\n\n${video}\n\n</${tag}>\n\nAfter[^1].\n\n[^1]: Real note`;
    const rendered = splitPullRequestBody(body).flatMap((segment) =>
      segment.kind === "markdown" && segment.footnotes ? [renderFootnotes(segment)] : [],
    );
    const ids = rendered.map(({ anchors }) => anchors.map(([id]) => id).filter(Boolean));
    expect(ids).toEqual([
      ["user-content-user-content-fnref-1"],
      ["user-content-user-content-fnref-1-2"],
      [],
    ]);
    expect(rendered.map(({ text }) => text.includes("↩"))).toEqual([false, false, true]);
    expect(rendered.at(-1)!.text).toContain("Real note");
  });

  it("ignores fenced footnote text after a leading BOM when numbering across lifted video", () => {
    const body = [
      "\uFEFF```\n[^b] fake\n```",
      "https://github.com/user-attachments/assets/a.mp4",
      "First[^a] then[^b].",
      "[^a]: note a\n[^b]: note b",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(renderFootnoteSegment(segments[2]!)).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
  });

  it("renders a body whose footnote seeds pass the budget as one document", () => {
    const body = Array.from({ length: 400 }, () => "x[^a][^a][^a]\n\nhttps://example.com/demo.mp4")
      .concat("[^a]: note")
      .join("\n\n");
    expect(splitPullRequestBody(body).map((segment) => segment.kind)).toEqual(["markdown"]);
  });

  it("numbers a footnote cited in a media table cell where the cell sits", () => {
    const table = ["<table>", "<tr><td>", "", "Before[^a]", "", "</td><td>", ""];
    const video = ["https://example.com/after.mp4", "", "</td></tr>", "</table>", ""];
    const body = [...table, ...video, "Then[^b].", "", "[^a]: First", "", "[^b]: Second"];
    const segments = splitPullRequestBody(body.join("\n"));
    const cell = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[0]! : null;
    expect(renderFootnotes(cell!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    const cellOnly = [...table, ...video, "[^a]: First"].join("\n");
    expect(renderFootnotes(splitPullRequestBody(cellOnly).at(-1)!).text).toContain("First");

    // A body made solely of one HTML media table still stubs and numbers footnotes in its cells.
    const tableOnly = [
      ...table,
      "https://example.com/after.mp4\n\nAfter[^b]\n\n[^a]: First\n\n[^b]: Second",
      "",
      "</td></tr>",
      "</table>",
    ].join("\n");
    const tableOnlySegments = splitPullRequestBody(tableOnly);
    const tableOnlyRow = tableOnlySegments[0]?.kind === "table" ? tableOnlySegments[0].rows[0] : [];
    expect(renderFootnotes(tableOnlyRow![0]!.segments[0]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(tableOnlyRow![1]!.segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(tableOnlySegments.at(-1)!).text).toMatch(/First.*Second/su);

    // GitHub reads a cell with no blank lines as raw HTML, so it cites nothing.
    const raw = ["<table>", "<tr><td>Before[^a]</td><td>", "", ...video, "Then[^a] and[^b]."];
    const rawCell = splitPullRequestBody(
      [...raw, "", "[^a]: First", "", "[^b]: Second"].join("\n"),
    );
    expect(rawCell[0]?.kind === "table" && rawCell[0].rows[0]![0]!.segments[0]).toMatchObject({
      text: "Before[^a]",
    });
    expect(renderFootnotes(rawCell[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
  });

  it("keeps a media table cell in Markdown after lifted media", () => {
    const cell = (open: string) =>
      [
        `<table>\n<tr><td>${open}https://example.com/demo.mp4\nAfter[^a]\n\n</td></tr>\n</table>`,
        "Then[^b].",
        "[^a]: First",
        "[^b]: Second",
      ].join("\n\n");
    const segments = splitPullRequestBody(cell("\n\n"));
    const after = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[1]! : null;
    expect(renderFootnotes(after!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    // Without a blank line the cell stays raw HTML across the video.
    const raw = splitPullRequestBody(cell("\n"));
    expect(renderFootnotes(raw[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
  });
});

describe("splitPullRequestBody", () => {
  it.each([
    ["caret-prefixed", "^release notes"],
    ["nonbreaking-space", "\u00a0"],
  ])("keeps a %s reference link across lifted video", (_kind, label) => {
    const video = "https://example.com/demo.mp4";
    const href = "https://example.com/notes";
    const body = `[Release notes][${label}]\n\n${video}\n\n[${label}]: ${href}`;
    const expectedLinks = [["Release notes", href, undefined]];
    expect(links(body).filter(([text]) => text === "Release notes")).toEqual(expectedLinks);

    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment", "markdown"]);
    const first = segments[0];
    expect(first?.kind === "markdown" ? links(first.text) : []).toEqual(expectedLinks);
  });
});

describe("pullRequestMarkdownExtensions", () => {
  it("links the host's references in prose and leaves links and code alone", () => {
    expect(links("Fixes #12 in **abcdef1**. [#13](https://example.com) `#14`")).toEqual([
      ["#12", "https://github.com/team/repo/issues/12", "reference"],
      ["abcdef1", "https://github.com/team/repo/commit/abcdef1", "commit"],
      ["#13", "https://example.com", undefined],
    ]);
  });
  it("renders GitHub emoji shortcodes in prose and leaves code literal", () => {
    const extensions = pullRequestMarkdownExtensions({
      provider: "github",
      url: "https://github.com/team/repo/pull/8",
    });
    const tree = wordsHast("Ship it :tada: :+1: `:tada:`", {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions,
    });
    const text = (node: Root | Element | Root["children"][number]): string => {
      if (node.type === "text") return node.value;
      if (node.type === "element" && node.tagName === "code") {
        return `\`${node.children.map(text).join("")}\``;
      }
      return "children" in node ? node.children.map(text).join("") : "";
    };
    expect(text(tree)).toBe("Ship it 🎉 👍 `:tada:`");
  });
});

describe("pullRequestCommentPreview", () => {
  it.each([
    ["<!-- hidden -->\n> [!WARNING]\n**Guard** [this](https://example.com).", "Guard this."],
    ["> [!WARNING]\\\n> **Guard** [this](https://example.com).", "Guard this."],
    [
      '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
      "Tasks keep the wrong computer",
    ],
    [
      "<details><summary>Review &amp; fixes</summary><p>First<br>Second</p></details>",
      "Review & fixes First Second",
    ],
    ['<p title="value > limit">Keep <strong>this</strong> readable.</p>', "Keep this readable."],
    [
      "Use `<div>` and `Promise<void>`.\n\n```html\n<span>example</span>\n```",
      "Use <div> and Promise<void>. <span>example</span>",
    ],
    ["![badge](https://example.com/badge.svg) **Review**", "badge Review"],
    ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
    ['Linux<img src="linux.svg">Windows', "Linux Windows"],
    ['Fixed.<img alt="Screenshot" src="a.png">Done', "Fixed. Screenshot Done"],
    ["Cache holds 10<sup>6</sup> entries, not 106.", "Cache holds 10⁶ entries, not 106."],
    ["Timeout is 10<sup>-3</sup> s; store H<sub>2</sub>O.", "Timeout is 10⁻³ s; store H₂O."],
    ["See note<sup>[2](#n2)</sup> and Q<sup>th</sup>.", "See note2 and Qth."],
    ["- [x] Ran the tests\n- [ ] Update the docs", "[x] Ran the tests [ ] Update the docs"],
    ["```md\n[!TIP]\n> [!WARNING]\n```\n\n    [!NOTE]", "[!TIP] > [!WARNING] [!NOTE]"],
    [
      "Review :codex-file-citation{purpose='output'} safely.",
      "Review :codex-file-citation{purpose='output'} safely.",
    ],
    [":codex-followup[Prepare **print** version]", ":codex-followup[Prepare **print** version]"],
    ["Approved :thumbsup: `:warning:`", "Approved 👍 :warning:"],
    ["Approved :thumbsup:", "Approved 👍", "forgejo"],
    ["Approved :thumbsup:", "Approved :thumbsup:", "bitbucket"],
    [
      ":bulb: *Suggestion:* keep `:bulb:` and :custom_team_icon:",
      "💡 Suggestion: keep :bulb: and :custom_team_icon:",
      "gitlab",
    ],
    ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
  ])("extracts readable text from %s", (body, expected, provider = "github") => {
    expect(pullRequestCommentPreview(body, provider)).toBe(expected);
  });

  it("reads text inside HTML nested deeper than the call stack", () => {
    const depth = 5000;
    const body = `Before ${"<sup>".repeat(depth)}deep${"</sup>".repeat(depth)} after`;
    expect(pullRequestCommentPreview(body, "github")).toBe("Before deep after");
  });
});
