import { describe, expect, it } from "vite-plus/test";

import type { PastedKey } from "./PastedSecretChips";
import { movePastedKeyPlaces, pastedKeyOffset } from "./pendingKeys";

const key = (id: number, before: string, after: string): PastedKey => ({
  id,
  name: `KEY_${id}`,
  value: "made-up",
  text: `line ${id}`,
  place: { before, after, ending: "\n" },
});

describe("pastedKeyOffset", () => {
  const place = { before: "a\n", after: "b\n", ending: "\n" };

  it.each([
    ["the draft is unchanged", "a\nb\n", 2],
    ["text was added after it", "a\nb\nmore", 2],
    ["text was added before it", "more a\nb\n", 7],
    ["both sides changed", "x\ny\n", null],
  ])("when %s", (_, prompt, offset) => {
    expect(pastedKeyOffset(place, prompt)).toBe(offset);
  });

  it.each([
    ["the text before it grew into a longer word", "fix", "", "fixed the bug", null],
    ["the text after it grew into a longer word", "", "bug", "debug", null],
    ["the line was pasted into a word", "de", "bug", "debug", null],
    ["only the text after it still marks a gap", "fix", "\nb", "fixed\nb", 5],
    ["a space follows", "fix", "", "fix the bug", 3],
  ])("does not split a word: %s", (_, before, after, prompt, offset) => {
    expect(pastedKeyOffset({ before, after, ending: "" }, prompt)).toBe(offset);
  });

  it("goes back to the start of a draft that only grew", () => {
    expect(pastedKeyOffset({ before: "", after: "b", ending: "\n" }, "b more")).toBe(0);
  });
});

describe("movePastedKeyPlaces", () => {
  // Both lines came from the same gap, so either order of pasting must keep first before second.
  it.each([
    [1, 2, "a\nline 1\n".length],
    [2, 1, "a\n".length],
  ])("after key %i, key %i keeps its order", (inserted, other, offset) => {
    const [moved] = movePastedKeyPlaces(
      [key(other, "a\n", "b")],
      { id: inserted, at: 2 },
      "a\nb",
      `a\nline ${inserted}\nb`,
    );
    expect(pastedKeyOffset(moved!.place, `a\nline ${inserted}\nb`)).toBe(offset);
  });
});
