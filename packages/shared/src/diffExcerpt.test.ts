import { describe, expect, it } from "vite-plus/test";

import { DIFF_EXCERPT_TRUNCATION_MARKER, findDiffExcerpt } from "./diffExcerpt.ts";

describe("findDiffExcerpt", () => {
  it("follows a truncated excerpt and keeps its full span", () => {
    const lines = [
      { change: "add" as const, content: "inserted" },
      { change: "add" as const, content: "alpha" },
      { change: "add" as const, content: "beta-long-snapshot" },
      { change: "add" as const, content: "gamma" },
    ];

    expect(
      findDiffExcerpt(
        lines,
        `@@ -0,0 +1,3 @@\n+alpha\n+beta-long${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        0,
        3,
      ),
    ).toEqual({ startIndex: 1, endIndex: 3 });

    // Cut right after a newline: the preceding line stays exact.
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,3 @@\n+alpha\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 3),
    ).toEqual({ startIndex: 1, endIndex: 3 });
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,2 @@\n+alph\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 2),
    ).toBeNull();

    // A full-span match beats a clipped match at nearIndex when lines above were deleted.
    expect(
      findDiffExcerpt(
        [
          { change: "add", content: "snapshot-prefix-one" },
          { change: "add", content: "snapshot-prefix-two" },
        ],
        `@@ -0,0 +2,2 @@\n+snapshot-prefix${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        1,
        2,
      ),
    ).toEqual({ startIndex: 0, endIndex: 1 });
  });
});
