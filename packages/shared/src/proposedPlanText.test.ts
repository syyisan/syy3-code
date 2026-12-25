import { expect, it } from "vite-plus/test";

import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "./proposedPlanText.ts";

it("skips empty plan headings without reading into the next line", () => {
  for (const [heading, title] of [
    ["#   \r\n###\t\r\n## ###\r\n## Real Title", "Real Title"],
    ["## # #", "#"],
    ["## ###\t###", "###"],
  ]) {
    const markdown = `${heading}\r\n\r\n## Summary\r\n\r\nBody text`;
    expect(proposedPlanTitle(markdown)).toBe(title);
    expect(stripDisplayedPlanMarkdown(markdown)).toBe("Body text");
  }
});

it("strips an underlined Summary immediately after the plan title", () => {
  expect(
    stripDisplayedPlanMarkdown(
      "# Release plan\r\n\r\n  sUmMaRy\r\n  ---\r\n\r\n# Deploy\r\n\r\nRun",
    ),
  ).toBe("# Deploy\n\nRun");
  expect(stripDisplayedPlanMarkdown("# Plan\n\nSummary\nof the work\n---")).toBe(
    "Summary\nof the work\n---",
  );
  expect(stripDisplayedPlanMarkdown("# Plan\n\nSteps\n---\n\nSummary\n---\n\nEnd")).toBe(
    "Steps\n---\n\nSummary\n---\n\nEnd",
  );
});
