// Cases the fork keeps after upstream PR `49319` trimmed the upstream copy tests, which stay verbatim.
import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";

import { markdownTree, wordsHast } from "./markdown/wordsHast";
import {
  chatMarkdownClipboardPayload,
  restorePastedMarkdownLinks,
} from "@t3tools/shared/markdownClipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "line breaks within a link",
      plain: "First\nSecond",
      html: '<a href="https://example.com/">First<br>Second</a>',
      expected: "[First](https://example.com/)\n[Second](https://example.com/)",
    },
    {
      case: "a backslash immediately before a link",
      plain: "\\Guide",
      html: '\\<a href="https://example.com/">Guide</a>',
      expected: "\\\\[Guide](https://example.com/)",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "visible labels surrounded by hidden content",
      plain: "Read the guide.",
      html: '<span hidden>Skip</span>Read <a href="https://example.com/guide">the <span style="display: none">hidden </span>guide</a>.',
      expected: "Read [the guide](https://example.com/guide).",
    },
    {
      case: "visible link overrides inside a hidden ancestor",
      plain: "Guide",
      html: '<span style="visibility:hidden">Skip <a style="visibility:visible" href="https://example.com/"><span style="display:none;visibility:visible">Skip </span>Guide</a></span>',
      expected: "[Guide](https://example.com/)",
    },
    {
      case: "destinations without an external link scheme and anchors with no label",
      plain: "Local, unavailable, and !Guide",
      html: '<a href="/local">Local</a>, <a>unavailable</a>, and !<a href="https://example.com/guide">Guide</a><a href="https://example.com/empty"></a>',
      expected: "Local, unavailable, and \\![Guide](https://example.com/guide)",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "query-like text outside a pasted link",
      plain: "See https://example.com/api/?view=full",
      html: '<p>See <a href="https://example.com/api/">https://example.com/api/</a>?view=full</p>',
      expected: "See [https://example.com/api/](https://example.com/api/)?view=full",
    },
    {
      case: "mailto links whose address has spaces",
      plain: "Email Jane today",
      html: '<p><a href="mailto:Jane Doe &lt;jane@example.com&gt;">Email Jane</a> today</p>',
      expected: "[Email Jane](mailto:Jane%20Doe%20<jane@example.com>) today",
    },
    {
      case: "links inside a numbered list whose plain text writes the numbers",
      plain: "1. Docs\n2. Site",
      html: '<ol><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ol>',
      expected: "1. [Docs](https://example.com/docs)\n2. [Site](https://example.com/site)",
    },
    {
      case: "links inside a bulleted list whose plain text writes the bullets",
      plain: "• Docs\n• Site",
      html: '<ul><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ul>',
      expected: "• [Docs](https://example.com/docs)\n• [Site](https://example.com/site)",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });

  it("round trips literal entity names in the destination", () => {
    const text = restorePastedMarkdownLinks(
      "Guide",
      '<a href="https://example.com/?q=&amp;copy;">Guide</a>',
    );
    expect(markdownTree(text)).toMatchObject({
      children: [
        {
          tagName: "p",
          children: [{ tagName: "a", properties: { href: "https://example.com/?q=&copy;" } }],
        },
      ],
    });
  });
});

describe("copying rendered Markdown links", () => {
  it.each([
    {
      source: 'abc<a href="https://example.com/"> there </a>friend',
      text: "abc there friend",
      links: [["https://example.com/", " there "]],
    },
    {
      source: "[ label ](https://example.com/)!",
      text: "label !",
      links: [["https://example.com/", " label "]],
    },
    {
      source:
        "Visit[ https://example.com/](https://example.com/)now or[ hi@example.com ](mailto:hi@example.com)today.",
      text: "Visit https://example.com/now or hi@example.com today.",
      links: [
        ["https://example.com/", " https://example.com/"],
        ["mailto:hi@example.com", " hi@example.com "],
      ],
    },
  ])("keeps link edge spaces when copying $source", ({ source, text, links }) => {
    const container = document.createElement("div");
    const renderMarkdown = (markdown: string) => {
      container.innerHTML = toHtml(
        wordsHast(markdown, {
          math: false,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        }),
      );
      return container.querySelector("p")!;
    };
    const selection = window.getSelection()!;
    document.body.append(container);
    try {
      const paragraph = renderMarkdown(source);
      expect(paragraph.innerText).toBe(text);
      selection.selectAllChildren(paragraph);
      const copied = chatMarkdownClipboardPayload(selection);
      const pasted = renderMarkdown(copied!.text);
      expect(pasted.innerText).toBe(text);
      expect(
        [...pasted.querySelectorAll("a")].map((anchor) => [
          anchor.getAttribute("href"),
          anchor.textContent,
        ]),
      ).toEqual(links);
    } finally {
      selection.removeAllRanges();
      container.remove();
    }
  });
});

it.each([
  ["<p>Run <code>npm test</code> now</p>", 3, 1],
  ["<p>Run <code>npm test</code></p>", 3, 0],
])("copies inline code without backticks when a drag goes just past it: %s", (html, start, end) => {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  try {
    const paragraph = root.firstElementChild!;
    const selection = window.getSelection()!;
    const last = end > 0 ? paragraph.lastChild! : paragraph;
    selection.setBaseAndExtent(paragraph.firstChild!, start, last, end || 2);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("npm test");
  } finally {
    root.remove();
  }
});
