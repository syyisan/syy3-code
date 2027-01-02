import { describe, expect, it } from "vite-plus/test";

import {
  arrangedSidebarRowLayout,
  insertSidebarRowSpacer,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  sidebarRowDropIndex,
  storedSidebarRowLayout,
  type SidebarRowLayout,
} from "./threadRowLayout.ts";

const ids = (tokens: ReadonlyArray<{ id: string }> | null) => tokens?.map((token) => token.id);
const LINES = ["top", "middle", "bottom", "hidden"] as const;
const VISIBLE_LINES = ["top", "middle", "bottom"] as const;

it("drops a chip on the nearest wrapped line from padding, a gap or its own line", () => {
  const chips = [
    { key: "icon", rect: { x: 0, y: 8, width: 30, height: 28 } },
    { key: "title", rect: { x: 36, y: 10, width: 100, height: 24 } },
    { key: "time", rect: { x: 0, y: 42, width: 60, height: 28 } },
  ];
  expect(sidebarRowDropIndex(chips, "branch", { x: 150, y: 2 })).toBe(2);
  expect(sidebarRowDropIndex(chips, "branch", { x: 45, y: 41 })).toBe(3);
  expect(sidebarRowDropIndex(chips, "time", { x: 0, y: 50 })).toBe(2);
});

describe("thread row lines", () => {
  const layout = resolveSidebarRowLayout({
    top: ["projectIcon", "projectName", "spacer"],
    middle: ["title"],
    bottom: ["branch", "spacer", "agents"],
  });
  const resolve = (hasBranch: boolean, keepLines: ReadonlyArray<"middle" | "bottom"> = []) =>
    resolveSidebarRowLines({
      lines: layout,
      titleLine: "middle",
      keepLines,
      hasContent: (token) => token.id === "title" || (token.id === "branch" && hasBranch),
    });

  it("folds a line with only agents and spacers, and moves its agents to the title's line", () => {
    const lines = resolve(false);
    expect(lines.bottom).toBeNull();
    expect(ids(lines.middle)).toEqual(["title", "agents"]);
    expect(ids(resolve(true).bottom)?.slice(0, 3)).toEqual(["branch", "spacer", "agents"]);
  });

  it("keeps a kept line with items, a spacer included, but never one with nothing on it", () => {
    expect(resolve(false, ["bottom"]).bottom).not.toBeNull();
    const empty = resolveSidebarRowLines({
      lines: { ...layout, bottom: [] },
      titleLine: "middle",
      keepLines: ["bottom"],
      hasContent: () => true,
    });
    expect(empty.bottom).toBeNull();
    const spacerOnly = {
      ...layout,
      bottom: [{ id: "spacer" as const, form: null, key: "spacer-9" }],
    };
    const hasContent = () => false;
    expect(
      resolveSidebarRowLines({
        lines: spacerOnly,
        titleLine: "middle",
        keepLines: ["bottom"],
        hasContent,
      }).bottom,
    ).not.toBeNull();
    expect(
      resolveSidebarRowLines({ lines: spacerOnly, titleLine: "middle", keepLines: [], hasContent })
        .bottom,
    ).toBeNull();
  });
});

describe("stored thread row layouts", () => {
  it.each([
    {
      name: "unknown ids, junk, and bad forms",
      stored: { top: ["", ":", "bogus", "branch:bogus"] },
    },
    { name: "duplicates", stored: { top: ["title", "time"], bottom: ["title", "time", "time"] } },
    { name: "a hidden title", stored: { hidden: ["title", "spacer"], keep: ["top", "hidden"] } },
  ])("tolerates $name and fills in what it never mentions", ({ stored }) => {
    const layout = resolveSidebarRowLayout(stored);
    const placed = LINES.flatMap((line) => layout[line]).filter((token) => token.id !== "spacer");
    expect(placed.map((token) => token.id).toSorted()).toEqual(
      SIDEBAR_ROW_ITEMS.map((item) => item.id)
        .filter((id) => id !== "spacer")
        .toSorted(),
    );
    expect(layout.hidden.map((token) => token.id)).not.toContain("title");
    expect(layout.keepLines).toEqual([]);
    expect(resolveSidebarRowLayout(storedSidebarRowLayout(layout))).toEqual(layout);
  });
});

// Mulberry32: seeded, so a failure reproduces from its iteration.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("layout edits", () => {
  it("keep every item once, the title visible, and survive a save after any edit sequence", () => {
    const next = random(42);
    const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(next() * values.length)]!;
    for (let run = 0; run < 60; run++) {
      let layout: SidebarRowLayout = resolveSidebarRowLayout({});
      for (let step = 0; step < 20; step++) {
        const keys = LINES.flatMap((line) => layout[line].map((token) => token.key));
        const index = pick([0, 1, 3, Number.POSITIVE_INFINITY]);
        layout = pick([
          () => moveSidebarRowToken(layout, pick(keys), pick(LINES), index),
          () => setSidebarRowTokenForm(layout, pick(keys), pick(["wide", "compact"] as const)),
          () => {
            // The settings screen toggles both lines together.
            const kept = next() < 0.5;
            return setSidebarRowLineKept(
              setSidebarRowLineKept(layout, "middle", kept),
              "bottom",
              kept,
            );
          },
          () => insertSidebarRowSpacer(layout, pick(VISIBLE_LINES), index).layout,
        ])();
        const tokens = LINES.flatMap((line) => layout[line]);
        const keysAfter = tokens.map((token) => token.key);
        expect(new Set(keysAfter).size, `run ${run} step ${step}`).toBe(keysAfter.length);
        expect(tokens.filter((token) => token.id !== "spacer")).toHaveLength(
          SIDEBAR_ROW_ITEMS.length - 1,
        );
        expect(ids(layout.hidden)).not.toContain("title");
        expect(ids(layout.hidden)).not.toContain("spacer");
        const saved = storedSidebarRowLayout(layout);
        const reloaded = resolveSidebarRowLayout(saved);
        expect(storedSidebarRowLayout(reloaded), `run ${run} step ${step}`).toEqual(saved);
      }
    }
  });
});

describe("item forms", () => {
  it("saves Environment as icon only, and keeps an unchanged layout saved as empty", () => {
    const layout = resolveSidebarRowLayout({});
    expect(storedSidebarRowLayout(layout)).toEqual({});
    const stored = storedSidebarRowLayout(setSidebarRowTokenForm(layout, "environment", "compact"));
    expect(stored.bottom?.[0]).toBe("environment:compact");
    expect(resolveSidebarRowLayout(stored).bottom[0]?.form).toBe("compact");
  });
});

describe("the stock card", () => {
  it.each([
    { name: "nothing stored", stored: {} },
    {
      name: "the default written out",
      stored: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment", "spacer", "terminals", "pullRequest", "issues", "agents"],
      },
    },
    { name: "only lines this version does not know", stored: { side: ["title"], keep: ["side"] } },
  ])("stays for $name", ({ stored }) => {
    expect(arrangedSidebarRowLayout(stored)).toBeNull();
  });

  it("gives way to any edit, and comes back once the edit is undone", () => {
    const stock = resolveSidebarRowLayout({});
    const moved = moveSidebarRowToken(stock, "branch", "bottom", 1);
    expect(arrangedSidebarRowLayout(storedSidebarRowLayout(moved))).toEqual(
      resolveSidebarRowLayout(storedSidebarRowLayout(moved)),
    );
    const back = moveSidebarRowToken(moved, "branch", "hidden", 0);
    expect(storedSidebarRowLayout(back)).toEqual({});
  });
});
