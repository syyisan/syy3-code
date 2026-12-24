import { describe, expect, it } from "vite-plus/test";

import {
  insertRankedSearchResult,
  scoreQueryMatch,
  scoreSubsequenceMatch,
} from "./searchRanking.ts";

describe("scoreQueryMatch", () => {
  it("treats boundary matches as stronger than generic contains matches", () => {
    const boundaryScore = scoreQueryMatch({
      value: "gh-fix-ci",
      query: "fix",
      exactBase: 0,
      prefixBase: 10,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
    });
    const containsScore = scoreQueryMatch({
      value: "highfixci",
      query: "fix",
      exactBase: 0,
      prefixBase: 10,
      boundaryBase: 20,
      includesBase: 30,
      boundaryMarkers: ["-"],
    });

    expect(boundaryScore).not.toBeNull();
    expect(containsScore).not.toBeNull();
    expect(boundaryScore!).toBeLessThan(containsScore!);
  });

  it("finds a boundary at a later occurrence of the query", () => {
    const scoreAtBoundary = (value: string, query: string, boundaryMarkers: string[]) =>
      scoreQueryMatch({
        value,
        query,
        exactBase: 0,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers,
      });

    expect(scoreAtBoundary("prefix-pre", "pre", ["-"])).toBe(20 + 7 * 2 + 7);
    expect(scoreAtBoundary("foo--bar", "bar", ["--"])).toBe(20 + 5 * 2 + 5);
  });
});

describe("scoreSubsequenceMatch", () => {
  it("scores tighter subsequences ahead of looser ones", () => {
    const compact = scoreSubsequenceMatch("ghfixci", "gfc");
    const spread = scoreSubsequenceMatch("github-fix-ci", "gfc");

    expect(compact).not.toBeNull();
    expect(spread).not.toBeNull();
    expect(compact!).toBeLessThan(spread!);
  });
});

describe("insertRankedSearchResult", () => {
  it("keeps the best-ranked candidates within the limit", () => {
    const ranked = [
      { item: "b", score: 20, tieBreaker: "b" },
      { item: "d", score: 40, tieBreaker: "d" },
    ];

    insertRankedSearchResult(ranked, { item: "a", score: 10, tieBreaker: "a" }, 2);
    insertRankedSearchResult(ranked, { item: "c", score: 30, tieBreaker: "c" }, 2);

    expect(ranked.map((entry) => entry.item)).toEqual(["a", "b"]);
    insertRankedSearchResult(ranked, { item: "b-better", score: 20, tieBreaker: "a" }, 2);

    expect(ranked.map((entry) => entry.item)).toEqual(["a", "b-better"]);
  });

  it("keeps the same results as sorting every candidate and taking the first ones", () => {
    const candidates = Array.from({ length: 200 }, (_, index) => ({
      item: index,
      score: (index * 37) % 11,
      tieBreaker: String.fromCharCode(97 + ((index * 13) % 5)),
    }));
    const sorted = candidates.toSorted(
      (left, right) => left.score - right.score || left.tieBreaker.localeCompare(right.tieBreaker),
    );
    for (const limit of [0, 1, 2, 7, 50, 200, 500]) {
      const ranked: typeof candidates = [];
      for (const candidate of candidates) insertRankedSearchResult(ranked, candidate, limit);
      expect(ranked).toEqual(sorted.slice(0, limit));
    }
  });
});
