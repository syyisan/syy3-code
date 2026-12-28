import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { formatHostedThreadLink, formatThreadLink } from "@t3tools/shared/threadLinks";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadLinkFilter, withoutThreadLinks } from "./guestLinks.ts";

const environmentId = EnvironmentId.make("0c66edae-8a8f-4ecd-965c-04e811437eaa");
const threadId = ThreadId.make("thread:elsewhere");
const ref = { environmentId, threadId };
const v2 = `t3-thread://v2/${environmentId}/${threadId}`;
const hosted = formatHostedThreadLink(ref, "Plan");
const url = /\((.+)\)/.exec(hosted)![1]!;

describe("withoutThreadLinks", () => {
  it.each([
    [`See ${formatThreadLink(ref, "Plan [v2]")}.`, "See Plan \\[v2\\]."],
    [`See ${formatThreadLink({ environmentId: null, threadId }, "Plan")}`, "See Plan"],
    [`See ${formatThreadLink(ref)} now`, "See thread now"],
    [`See ${hosted} now`, "See Plan now"],
    [`See ${url} now`, "See thread now"],
    [formatHostedThreadLink(ref, "Plan", "https://my.server.test:8443"), "Plan"],
    [`https://my.server.test/${environmentId}/${threadId}`, "thread"],
    [`\`[Plan](${v2})\` and \`${v2}\``, "`Plan` and `thread`"],
    [`\`\`\`md\n[Plan](${v2})\n<${v2}>\n\`\`\`\nDone`, "```md\nPlan\nthread\n```\nDone"],
    [JSON.stringify({ link: v2 }), '{"link":"thread"}'],
    [JSON.stringify({ link: v2, url }).replaceAll("/", "\\/"), '{"link":"thread","url":"thread"}'],
    ...["/", ".", "/.", "-x", "/?tab=1"].map((end) => [
      `Open https://my.server.test/${environmentId}/${environmentId}${end}`,
      `Open thread${{ ".": ".", "/.": ".", "/?tab=1": "?tab=1" }[end] ?? ""}`,
    ]),
    // A reply still being written ends anywhere in a link.
    [`See [Plan](${v2.slice(0, -4)}`, "See [Plan](thread"],
  ])("writes %j as %j", (text, shown) => {
    expect(withoutThreadLinks(text)).toBe(shown);
  });

  it("keeps the words of a quote and its comment", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("message:elsewhere"),
      text: "Ship it",
      comment: "Why",
      start: 0,
      end: 7,
      prefix: "",
      suffix: "",
    });
    const shown = withoutThreadLinks(`About ${quote} then`);
    expect(shown).toContain("Ship it");
    expect(shown).toContain("Why");
    for (const cut of [quote, `${quote.slice(0, 90)}`]) {
      expect(withoutThreadLinks(cut)).not.toMatch(/elsewhere|0c66edae/);
    }
  });

  it("keeps JSON with a quote in it readable", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("message:elsewhere"),
      text: 'Say "ship it"\nnow',
      start: 0,
      end: 17,
      prefix: "",
      suffix: "",
    });
    const shown = withoutThreadLinks(JSON.stringify({ count: 1, notes: [`About ${quote}`] }));
    expect(JSON.parse(shown)).toMatchObject({
      count: 1,
      notes: [expect.stringContaining('> Say "ship it"\n> now')],
    });
    expect(shown).not.toMatch(/elsewhere|0c66edae/);
  });

  it.each([
    "photo.png",
    `${environmentId}.png`,
    `${environmentId}-small.png`,
    `${environmentId}/a`,
  ])("leaves other links alone, such as one to %s", (path) => {
    const text = `[Docs](https://example.test/a) https://cdn.example.test/${environmentId}/${path}`;
    expect(withoutThreadLinks(text)).toBe(text);
  });
});

describe("withoutThreadLinks without a parse", () => {
  const escaped = url.replace("%3A", "\\%3A").replaceAll("-", "\\-");
  const shapesOf = (href: string) => [
    href,
    `<${href}>`,
    `[Plan](${href})`,
    `[Plan [draft]](${href})`,
    `[Plan \`a]\` <b>](${href} "Title")`,
    `[![Plan](${href})](${href})`,
    `[Plan](<${href}>)`,
    `[Plan][ref]\n\n[ref]: ${href}`,
    `- item\n\n      ${href}`,
    `\`\`\`\n${href}\n\`\`\``,
    `\`${href}\``,
    `$x ${href}$`,
    `<a href="${href}">Plan</a>`,
    `<!-- ${href}`,
    `| a |\n| - |\n| ${href} |`,
  ];
  const shapes = [
    ...[v2, url, escaped, `https://my.server.test/${environmentId}/${threadId}`].flatMap(shapesOf),
    JSON.stringify({ v2, url }),
  ];
  const id = /elsewhere|0c66edae|04e81143/;

  it.each(shapes)("names no other thread in %j", (shape) => {
    for (const before of ["", "- ".repeat(40), "> ".repeat(40), "text\n\n".repeat(3_000)]) {
      for (const text of [`${before}${shape}`, `${before}${shape}\n\nSee ${v2}`]) {
        expect(withoutThreadLinks(text)).not.toMatch(id);
        expect(withoutThreadLinks(text, { streaming: true })).not.toMatch(id);
      }
    }
  });

  it("names no other thread wherever a streaming text is cut", () => {
    const text = [v2, url, escaped].flatMap(shapesOf).join("\n\n");
    for (let end = 1; end < text.length; end += 7) {
      const shown = withoutThreadLinks(text.slice(0, end), { streaming: true });
      expect(shown).not.toMatch(/elsewhere|0c66edae-8a8f/);
    }
  });
});

describe("threadLinkFilter", () => {
  const running = { restart: false, last: false };
  const text = [
    `Read [Plan](${v2}) and ${v2}, or`,
    `<${url}>; https://my.server.test/${environmentId}/${environmentId}`,
    JSON.stringify({ link: v2 }).replaceAll("/", "\\/"),
    "then done",
  ].join("\n");

  it("shows no part of an id, wherever the text is cut", () => {
    for (let cut = 1; cut < text.length; cut += 1) {
      const links = threadLinkFilter();
      const parts = [text.slice(0, cut), text.slice(cut, cut + 9), text.slice(cut + 9)];
      const shown = parts.map((part) => links.next(part, running));
      shown.push(links.next("", { restart: false, last: true }));
      expect(shown.join("")).not.toMatch(/elsewhere|[0-9a-f]{4}/);
      expect(shown.join("")).toMatch(/^Read .*Plan.*then done$/s);
    }
    const links = threadLinkFilter();
    const shown = Array.from(text, (character) => links.next(character, running));
    expect(shown.join("")).not.toMatch(/elsewhere|[0-9a-f]{4}/);
  });

  it("keeps back only what can still become a link", () => {
    const links = threadLinkFilter();
    expect(links.next("Continue? [y/N]", running)).toBe("Continue? [y/N]");
    expect(links.next(" See https://example.test/a", running)).toBe(" See ");
    expect(links.next("/b now", running)).toBe("https://example.test/a/b now");
    expect(links.next("ends in ht", running)).toBe("ends in ");
    expect(links.next("", { restart: false, last: true })).toBe("ht");
  });

  it("holds a bounded part of a link that does not end, and none of the rest", () => {
    const links = threadLinkFilter();
    links.next(`Go t3-thread://v2/${"a".repeat(3_000)}`, running);
    const shown = [
      links.next("b".repeat(3_000), running),
      links.next(`c/${threadId}`, running),
      links.next(`${threadId} now`, running),
    ];
    expect(shown).toEqual(["thread", "", " now"]);
  });

  it("forgets a held link when the output starts over", () => {
    const links = threadLinkFilter();
    links.next(`Go ${v2}`, running);
    expect(links.next("Again", { restart: true, last: false })).toBe("Again");
  });
});
