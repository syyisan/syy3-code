import { describe, expect, it } from "vite-plus/test";

import { buildProposedPlanMarkdownFilename } from "./proposedPlan";

describe("buildProposedPlanMarkdownFilename", () => {
  it.each([
    ["# CON\n", "con-plan.md"],
    ["# LPT1\n", "lpt1-plan.md"],
    ["# Console\n", "console.md"],
  ])("avoids Windows device names for %j", (markdown, filename) => {
    expect(buildProposedPlanMarkdownFilename(markdown)).toBe(filename);
  });
});
