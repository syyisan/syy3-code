import { describe, expect, it } from "vite-plus/test";

import {
  debouncedPullRequestCompletionSearch,
  detectPullRequestComposerTrigger,
  insertPullRequestCompletion,
  narrowPullRequestMentions,
  narrowPullRequestReferences,
  pullRequestCompletionKey,
  pullRequestCompletions,
} from "./pullRequestComposerTrigger.ts";

const GITLAB = { mentions: true, referenceSigils: ["#", "!"] } as const;

describe("detectPullRequestComposerTrigger", () => {
  it.each([
    ["@", 0, "@", ""],
    ["cc @ju", 3, "@", "ju"],
    ["line one\n@first.last", 9, "@", "first.last"],
    ["@jane-doe more", 0, "@", "jane-doe"],
    ["cc @김철", 3, "@", "김철"],
    ["@ㄱ", 0, "@", "ㄱ"],
    ["@प्रिया", 0, "@", "प्रिया"],
    ["fixes #", 6, "#", ""],
    ["see #12", 4, "#", "12"],
    ["after !5", 6, "!", "5"],
    ["#crash", 0, "#", "crash"],
    ["Thanks (@ju)", 8, "@", "ju"],
    ["(cc @ju)", 4, "@", "ju"],
  ])("finds the trigger in %j", (text, rangeStart, sigil, query) => {
    const cursor = rangeStart + 1 + query.length;
    expect(detectPullRequestComposerTrigger(text, cursor, GITLAB)).toEqual({
      kind: sigil === "@" ? "mention" : "reference",
      sigil,
      query,
      rangeStart,
      rangeEnd: cursor,
    });
  });

  it.each([
    ["mail me at jane@example.com", "mail me at jane@example.com".length],
    ["@jane done", "@jane done".length],
    ["@-jane", "@-jane".length],
    ["`@decorator`", "`@decorator".length],
    ["@jane", 3],
    ["C#", 2],
    ["![image", "![image".length],
    ["## Heading", 2],
    ["(jane@example.com)", 17],
    ["(see #12)", 8],
  ])("ignores %j", (text, cursor) => {
    expect(detectPullRequestComposerTrigger(text, cursor, GITLAB)).toBeNull();
  });

  it.each([
    ["@ju", {}],
    ["#12", { mentions: true }],
    ["!important", { mentions: true, referenceSigils: ["#"] }],
    ["#12", { mentions: true, referenceSigils: [] }],
  ] as const)("ignores %j on a host that cannot complete it", (text, support) => {
    expect(detectPullRequestComposerTrigger(text, text.length, support)).toBeNull();
  });
});

describe("insertPullRequestCompletion", () => {
  it.each([
    ["", "thanks @julius ", "thanks @julius ".length, false],
    ["\nnext line", "thanks @julius \nnext line", "thanks @julius ".length, false],
    ["\r\nnext line", "thanks @julius \r\nnext line", "thanks @julius ".length, false],
    // Past a skipped space the caret is off the token, so returning to it reopens the list.
    [" )", "thanks @julius )", "thanks @julius ".length, false],
    [")", "thanks @julius)", "thanks @julius".length, true],
  ])("replaces the partial token before %j", (suffix, inserted, cursor, stillTriggers) => {
    const text = `thanks @ju${suffix}`;
    const trigger = detectPullRequestComposerTrigger(text, "thanks @ju".length, GITLAB)!;
    expect(insertPullRequestCompletion(text, trigger, "@julius")).toEqual({
      text: inserted,
      cursor,
      stillTriggers,
    });
  });

  it("reuses the space that already follows and moves past it", () => {
    const text = "#1 please look";
    const trigger = detectPullRequestComposerTrigger(text, 2, GITLAB)!;
    const inserted = insertPullRequestCompletion(text, trigger, "#123");
    expect(inserted).toEqual({
      text: "#123 please look",
      cursor: "#123 ".length,
      stillTriggers: false,
    });
    expect(detectPullRequestComposerTrigger(inserted.text, inserted.cursor, GITLAB)).toBeNull();
  });
});

describe("pullRequestCompletionKey", () => {
  it("backs up one code unit when the 100-unit cap splits a surrogate pair", () => {
    const query = `${"界".repeat(99)}𠀀`;
    const trigger = detectPullRequestComposerTrigger(`!${query}`, query.length + 1, {
      referenceSigils: ["!"],
    })!;
    const key = pullRequestCompletionKey(trigger);
    expect(key).toBe(`!${"界".repeat(99)}`);
    expect(debouncedPullRequestCompletionSearch(trigger, key)).toBe("界".repeat(99));
    expect(trigger.query).toBe(query);
  });

  it("keeps a surrogate pair that ends at the 100-unit cap", () => {
    const prefix = `${"界".repeat(98)}𠀀`;
    expect(pullRequestCompletionKey({ sigil: "!", query: `${prefix}界` })).toBe(`!${prefix}`);
  });

  it("composes accents before the 100-unit cap so both spellings send the same search", () => {
    const prefix = "a".repeat(99);
    const key = `#${prefix}\u00e9`;
    expect(pullRequestCompletionKey({ sigil: "#", query: `${prefix}\u00e9` })).toBe(key);
    expect(pullRequestCompletionKey({ sigil: "#", query: `${prefix}e\u0301` })).toBe(key);
  });

  it("sends a query within the cap as typed", () => {
    expect(pullRequestCompletionKey({ sigil: "@", query: "e\u0301" })).toBe("@e\u0301");
  });
});

describe("debouncedPullRequestCompletionSearch", () => {
  it.each([
    ["a settled search", { sigil: "#" }, "#crash", "crash"],
    ["a settled bare sigil", { sigil: "@" }, "@", undefined],
    ["a lagging search", { sigil: "#" }, "#cra", "cra"],
    ["the other sigil's key", { sigil: "!" }, "#12", undefined],
    ["no key yet", { sigil: "#" }, null, undefined],
  ] as const)("sends %s as the host search", (_, trigger, key, sent) => {
    expect(debouncedPullRequestCompletionSearch(trigger, key)).toBe(sent);
  });
});

describe("narrowPullRequestMentions", () => {
  it("matches login or name, case-insensitively, up to the limit", () => {
    const users = [
      { login: "TonybynMp4", name: null },
      { login: "16g", name: "Tom" },
      { login: "theo", name: "Theo" },
    ];
    expect(narrowPullRequestMentions(users, "to", 5).map((u) => u.login)).toEqual([
      "TonybynMp4",
      "16g",
    ]);
    expect(narrowPullRequestMentions(users, "", 2)).toHaveLength(2);
  });
});

describe("narrowPullRequestReferences", () => {
  it("does not let a looser accent match take the place of one that matches as typed", () => {
    const titles = ["Jose one", "Jose two", "José three"];
    const candidates = titles.map((title, index) => ({
      reference: `#${index + 1}`,
      number: index + 1,
      title,
    }));
    expect(
      narrowPullRequestReferences(candidates, { sigil: "#", query: "josé" }, 2).map((c) => c.title),
    ).toEqual(["José three", "Jose one"]);
    const users = titles.map((name, index) => ({ login: `user-${index}`, name }));
    expect(narrowPullRequestMentions(users, "Jose\u0301", 1).map((u) => u.name)).toEqual([
      "José three",
    ]);
  });

  it("keeps the sigil's kind and matches a number prefix or the title", () => {
    const candidates = [
      { reference: "#12", number: 12, title: "Crash on start" },
      { reference: "!12", number: 12, title: "Fix the crash" },
      { reference: "#3", number: 3, title: "Issue 12 follow-up" },
      { reference: "#120", number: 120, title: "Docs" },
    ];
    const narrowed = (sigil: "#" | "!", query: string) =>
      narrowPullRequestReferences(candidates, { sigil, query }, 5).map((c) => c.reference);
    expect(narrowed("#", "12")).toEqual(["#12", "#3", "#120"]);
    expect(narrowed("!", "CRASH")).toEqual(["!12"]);
    expect(narrowed("#", "")).toEqual(["#12", "#3", "#120"]);
  });
});

describe("pullRequestCompletions", () => {
  it("treats medial, final and capital sigma as the same letter", () => {
    const options = {
      authors: [{ login: "alex", name: "Νίκος", avatarUrl: null }],
      references: [
        { reference: "!23", kind: "change-request", number: 23, title: "ΟΣΑ", state: "open" },
      ],
    } as const;
    const tokens = (text: string) =>
      pullRequestCompletions(
        detectPullRequestComposerTrigger(text, text.length, GITLAB),
        options,
        5,
      ).map((completion) => completion.token);
    expect(tokens("@Σ")).toEqual(["@alex"]);
    expect(tokens("!ος")).toEqual(["!23"]);
  });

  it("matches precomposed, decomposed and unaccented letters alike", () => {
    const options = {
      authors: [{ login: "contributor", name: "Jos\u00e9", avatarUrl: null }],
      references: [
        { reference: "#7", kind: "issue", number: 7, title: "Caf\u00e9 fix", state: "open" },
      ],
    } as const;
    const tokens = (text: string) =>
      pullRequestCompletions(
        detectPullRequestComposerTrigger(text, text.length, GITLAB),
        options,
        5,
      ).map((completion) => completion.token);
    expect(tokens("@Jos\u00e9")).toEqual(["@contributor"]);
    expect(tokens("@Jose\u0301")).toEqual(["@contributor"]);
    expect(tokens("#Caf\u00e9")).toEqual(["#7"]);
    expect(tokens("#Cafe\u0301")).toEqual(["#7"]);
    expect(tokens("@Jose")).toEqual(["@contributor"]);
  });
});
