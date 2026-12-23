import { describe, expect, it } from "vite-plus/test";

import { formatCompactDiffCount } from "./DiffStatLabel";

const decimalFormat = (locale: string) =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

describe("formatCompactDiffCount", () => {
  it("promotes counts when rounding reaches the next suffix", () => {
    const en = decimalFormat("en");
    expect(formatCompactDiffCount(999_499, en)).toBe("999k");
    expect(formatCompactDiffCount(999_500, en)).toBe("1m");
    expect(formatCompactDiffCount(999_499_999, en)).toBe("999m");
    expect(formatCompactDiffCount(999_500_000, en)).toBe("1b");
  });

  it.each([
    [1_150, "en", "1.2k"],
    [8_350_000, "en", "8.4m"],
    [1_150, "de", "1,2k"],
  ])("rounds the exact half step %d up in %s", (value, locale, expected) => {
    expect(formatCompactDiffCount(value, decimalFormat(locale))).toBe(expected);
  });
});
