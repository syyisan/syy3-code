import { describe, expect, it, vi } from "vite-plus/test";

import { graphemePrefix, graphemePrefixByCodePoints, graphemeSuffix } from "./graphemes.ts";

const CLUSTERS = [
  ["an emoji", "😀"],
  ["a flag", "🇯🇵"],
  ["a joined emoji", "👩‍💻"],
  ["a skin tone", "👍🏽"],
  ["an accented letter", "e\u0301"],
  ["a Myanmar vowel sign", "\u1000\u102b"],
  ["a surrogate-pair vowel sign", "\u{11103}\u{1112C}"],
  ["a Devanagari conjunct", "क्ष"],
  ["CRLF", "\r\n"],
] as const;

describe.each(CLUSTERS)("cutting next to %s", (_name, cluster) => {
  it("keeps the cluster whole or drops it, never part of it", () => {
    const head = `ab${cluster}cd`;
    for (let limit = 2; limit < 2 + cluster.length; limit++) {
      expect(graphemePrefix(head, limit)).toBe("ab");
      expect(graphemeSuffix(head, limit)).toBe("cd");
    }
    expect(graphemePrefix(head, 2 + cluster.length)).toBe(`ab${cluster}`);
    expect(graphemeSuffix(head, 2 + cluster.length)).toBe(`${cluster}cd`);
  });
});

describe("graphemePrefix", () => {
  it("pairs a run of flags from its start", () => {
    expect(graphemePrefix("🇯🇵".repeat(50), 102)).toBe("🇯🇵".repeat(25));
  });

  it("returns text within the limit as it is", () => {
    expect(graphemePrefix("👩‍💻", 5)).toBe("👩‍💻");
    expect(graphemePrefix("abc", 0)).toBe("");
  });

  it("keeps whole code points of a first cluster longer than the limit", () => {
    expect(graphemePrefix("👩‍👩‍👧", 4)).toBe("👩‍");
    expect(graphemePrefix("👩‍👩‍👧", 3)).toBe("👩‍");
  });

  it("looks only near the cut of a large text", () => {
    const large = "あ".repeat(1024 * 1024);
    let longestRead = 0;
    const segment = Intl.Segmenter.prototype.segment;
    Intl.Segmenter.prototype.segment = function (input) {
      longestRead = Math.max(longestRead, input.length);
      return segment.call(this, input);
    };
    try {
      expect(graphemePrefix(large, 300)).toBe("あ".repeat(300));
      expect(graphemeSuffix(large, 300)).toBe("あ".repeat(300));
    } finally {
      Intl.Segmenter.prototype.segment = segment;
    }
    expect(longestRead).toBeGreaterThan(0);
    expect(longestRead).toBeLessThan(400);
  });
});

describe("graphemePrefixByCodePoints", () => {
  it("counts code points instead of UTF-16 units", () => {
    expect(graphemePrefixByCodePoints("😀😀😀", 2)).toBe("😀😀");
    expect(graphemePrefixByCodePoints("😀🇯🇵x", 2)).toBe("😀");
    expect(graphemePrefixByCodePoints("😀🇯🇵", 3)).toBe("😀🇯🇵");
  });

  it("returns text that already fits without walking it", () => {
    using walk = vi.spyOn(String.prototype, Symbol.iterator);
    const text = graphemePrefixByCodePoints("fits", 4);
    const walks = walk.mock.calls.length;
    expect([text, walks]).toEqual(["fits", 0]);
  });
});

describe("graphemeSuffix", () => {
  it.each([10, 50, 51])("pairs a run of %i flags from its start", (count) => {
    for (const before of ["", "a", "é🚀"]) {
      for (let limit = 4; limit < 16; limit++) {
        expect(graphemeSuffix(before + "🇯🇵".repeat(count), limit)).toBe(
          "🇯🇵".repeat(Math.floor(limit / 4)),
        );
      }
    }
    // An odd indicator ends the run, so the pairs cannot be counted from the end.
    expect(graphemeSuffix(`${"🇯🇵".repeat(count)}🇯x`, 9)).toBe("🇯🇵🇯x".slice(0, 7));
  });

  it("keeps whole code points of a last cluster longer than the limit", () => {
    expect(graphemeSuffix("👩‍👩‍👧", 3)).toBe("‍👧");
    expect(graphemeSuffix("👩‍👩‍👧", 1)).toBe("");
  });
});
