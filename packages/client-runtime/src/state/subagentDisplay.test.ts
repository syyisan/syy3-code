import { describe, expect, it } from "vite-plus/test";

import {
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it.each(["🇯🇵", "👩‍💻", "e\u0301"])("keeps %s whole at the preview boundary", (grapheme) => {
  const prefix = "a".repeat(281 - grapheme.length);
  expect(
    subagentDetailPreview({ status: "running", progress: `${prefix}${grapheme} trailing` }),
  ).toBe(`${prefix}…`);
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
    [
      "Summary\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`",
      "Summary Follow-up Result: fixed all of snake_case",
    ],
    ["**Added** `__init__.py` under `src/**/*.ts`", "Added __init__.py under src/**/*.ts"],
    ["Issue #12: 2 * 3 * 4 = 24 and a*b*c", "Issue #12: 2 * 3 * 4 = 24 and a*b*c"],
    [
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
    ],
  ])("shows the card text for %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});

describe("subagentCardPreview", () => {
  it("drops Markdown syntax and the placeholder a child task ends with", () => {
    expect(
      subagentCardPreview({
        status: "completed",
        result: "Summary.\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`",
      }),
    ).toBe("Summary. Follow-up Result: fixed all of snake_case");
    expect(subagentCardPreview({ status: "running", progress: "_Reading_ files" })).toBe(
      "Reading files",
    );
    expect(
      subagentCardPreview({
        status: "completed",
        result: "Child task ended with status completed",
      }),
    ).toBeNull();
  });
});
