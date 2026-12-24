import { describe, expect, it } from "vite-plus/test";

import { deriveSubagentElapsedMs, formatDuration } from "./orchestrationTiming.ts";
import { formatLiveDuration } from "./orchestrationTimingCopy.ts";

describe("formatDuration", () => {
  it.each([
    [59_000, "59s"],
    [59_500, "1m 0s"],
    [60_000, "1m 0s"],
    [720_000, "12m 0s"],
    [736_000, "12m 16s"],
    [3_600_000, "1h"],
    [3_660_000, "1h 1m 0s"],
  ])("formats %i milliseconds as %s", (durationMs, expected) => {
    expect(formatDuration(durationMs)).toBe(expected);
  });
});

describe("formatLiveDuration", () => {
  it("writes tenths with the locale's decimal mark", () => {
    expect(formatLiveDuration(1_540, undefined, "de-DE")).toBe("1,5s");
    expect(formatLiveDuration(2_000, undefined, "en-US")).toBe("2.0s");
  });
});

describe("deriveSubagentElapsedMs", () => {
  const startedAt = "2026-09-21T12:00:00.000Z";
  const completedAt = "2026-09-21T12:00:10.000Z";
  const now = Date.parse("2026-09-21T13:00:00.000Z");
  it.each(["idle", "completed", "failed"] as const)(
    "does not count the age of %s work with unknown completion timing",
    (status) => {
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt: null }, now)).toBeNull();
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt }, now)).toBe(10_000);
    },
  );
  it("counts a resumed activation despite a stale previous completion timestamp", () => {
    expect(deriveSubagentElapsedMs({ status: "running", startedAt, completedAt }, now)).toBe(
      3_600_000,
    );
    expect(
      deriveSubagentElapsedMs({ status: "running", startedAt: null, completedAt: null }, now),
    ).toBeNull();
  });
});
