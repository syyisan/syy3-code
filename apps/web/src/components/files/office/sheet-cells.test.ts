import { describe, expect, it } from "vite-plus/test";

import { selectionAt, selectionKeyReducer } from "@betteroffice/xlsx/headless";

import { coverMerges, isSignedNumberDisplay, skipHidden } from "./sheet-cells";

describe("coverMerges", () => {
  it.each([false, true])("expands a long merge chain (reversed: %s)", (reversed) => {
    const count = 15_000;
    const merges = Array.from({ length: count }, (_, i) => ({
      top: i,
      bottom: i + 1,
      left: i % 2,
      right: i % 2,
    }));
    if (reversed) merges.reverse();
    const range = { top: count, bottom: count, left: 0, right: 1 };

    expect(coverMerges(range, merges)).toEqual({ ...range, top: 0 });
    expect(range.top).toBe(count);
  });

  it("revisits merges reached through expansion on every edge without including distant merges", () => {
    const merges = [
      { top: 1, bottom: 1, left: 0, right: 2 },
      { top: 1, bottom: 2, left: 3, right: 3 },
      { top: 3, bottom: 3, left: 3, right: 5 },
      { top: 2, bottom: 5, left: 2, right: 2 },
      { top: 6, bottom: 7, left: 6, right: 7 },
    ];
    const range = { top: 3, bottom: 3, left: 2, right: 3 };

    expect(coverMerges(range, merges)).toEqual({ top: 1, bottom: 5, left: 0, right: 5 });
    expect(coverMerges(range, [])).toEqual(range);
    expect(coverMerges({ top: 6, bottom: 6, left: 0, right: 0 }, merges)).toEqual({
      top: 6,
      bottom: 6,
      left: 0,
      right: 0,
    });
  });
});

describe("skipHidden", () => {
  it("keeps a Ctrl+Arrow jump inside the used range when its last row or column is hidden", () => {
    const limits = { rows: 3, cols: 3, rowsPerPage: 10 };
    const a1 = selectionAt({ row: 0, col: 0 });
    const lastHidden = [{ start: 2, end: 2 }];
    const jump = (key: string, hidden: Parameters<typeof skipHidden>[2]) => {
      const action = selectionKeyReducer(
        a1,
        { key, shiftKey: false, ctrlKey: true, metaKey: false },
        limits,
      );
      if (action.type !== "move") throw new Error(`expected a move for ${key}`);
      return skipHidden(a1.focus, action.selection, hidden, {
        row: limits.rows - 1,
        col: limits.cols - 1,
      });
    };

    // The jump cannot land on the hidden edge, so it stays put rather than passing the used range.
    expect(jump("ArrowRight", { rows: [], columns: lastHidden })).toEqual(a1);
    expect(jump("ArrowDown", { rows: lastHidden, columns: [] })).toEqual(a1);
  });
});

it("copies signed numbers as numbers unless their text could run as a formula", () => {
  const numbers = [
    "-12.50",
    "-€.50",
    "-1 234,50 €",
    "-50 %",
    "-1.2E5",
    "+1.5e+3",
    "-1.E5",
    "-5 kg",
  ];
  const formulas = ["=1+1", "+1+1", "-A1", "-$E1", "+Budget", "- Budget", "-1-SUM(1)", "-1!A1"];
  expect([...numbers, ...formulas].filter(isSignedNumberDisplay)).toEqual(numbers);
});
