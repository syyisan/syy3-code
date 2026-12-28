import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });

  it("starts a long segment's tail on a word, not mid-word", () => {
    expect(splitForMiddleTruncate("t3/clone-repo-to-other-machine")?.tail).toBe("machine");
    expect(splitForMiddleTruncate("t3/investigate-release-build-times")?.tail).toBe("times");
  });

  it("falls back to an earlier word when the last one is too short", () => {
    expect(splitForMiddleTruncate("t3/compare-long-featurenames-ab")?.tail).toBe("featurenames-ab");
  });

  it("keeps the fixed tail when no word break is near", () => {
    expect(splitForMiddleTruncate("t3/abcdefghijklmnopqrstuvwxyz")?.tail).toBe("qrstuvwxyz");
  });

  it("respects an explicit tail length", () => {
    expect(splitForMiddleTruncate("t3/clone-repo-to-other-machine", 6)?.tail).toBe("achine");
  });

  it("keeps a flag together when the cut falls between its indicators", () => {
    const flag = "\uD83C\uDDEF\uD83C\uDDF5";
    const value = `${"a".repeat(11)}${flag}${"b".repeat(9)}`;
    const whole = {
      head: "a".repeat(11),
      tail: `${flag}${"b".repeat(9)}`,
    };
    // Default tail: branch labels and the project breadcrumb pass no tail length.
    expect(splitForMiddleTruncate(value)).toEqual(whole);
    expect(splitForMiddleTruncate(value, 10)).toEqual(whole);
  });

  it("keeps a flag that already sits wholly in the head", () => {
    const flag = "\uD83C\uDDEF\uD83C\uDDF5";
    const split = splitForMiddleTruncate(`${"a".repeat(10)}${flag}${"b".repeat(10)}`, 10);
    expect(split).toEqual({
      head: `${"a".repeat(10)}${flag}`,
      tail: "b".repeat(10),
    });
  });

  it("never cuts inside a grapheme cluster", () => {
    expect(splitForMiddleTruncate("readme-file-👨‍👩‍👧", 2)).toEqual({
      head: "readme-file-",
      tail: "👨‍👩‍👧",
    });
    expect(splitForMiddleTruncate("thumbs-up-👍🏽", 1)).toEqual({
      head: "thumbs-up-",
      tail: "👍🏽",
    });
    expect(splitForMiddleTruncate("👨‍👩‍👧‍👦", 2)).toBeNull();
  });

  it("never starts the tail on a Myanmar vowel sign split off its letter", () => {
    // Intl.Segmenter gives ာ (U+102C) its own cluster, so the cut must move before ရော.
    expect(splitForMiddleTruncate("ဈေးဆိုင် အရောင်းစာရင်း")).toEqual({
      head: "ဈေးဆိုင် အ",
      tail: "ရောင်းစာရင်း",
    });
  });
});
