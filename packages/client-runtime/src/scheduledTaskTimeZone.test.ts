import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { nextLocalHour, scheduleTimeZoneLabel } from "./scheduledTaskTimeZone.ts";

it("uses short names instead of full IANA zones", () => {
  expect(scheduleTimeZoneLabel(undefined)).toBeUndefined();
  expect(scheduleTimeZoneLabel("Unsupported/Zone")).toBeUndefined();
  expect(scheduleTimeZoneLabel("Etc/UTC")).toBe("UTC");
  expect(scheduleTimeZoneLabel("America/Los_Angeles")).toMatch(/^(PT|Los Angeles Time)$/);
  expect(scheduleTimeZoneLabel("America/Los_Angeles", "2027-01-15T17:00:00Z")).toBe("PST");
  expect(scheduleTimeZoneLabel("America/Los_Angeles", "2027-07-15T16:00:00Z")).toBe("PDT");
});

describe("nextLocalHour", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rounds to the next local hour in a half-hour offset zone", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    // 10:10 IST; rounding to the UTC hour would suggest 10:30.
    expect(nextLocalHour(Date.parse("2026-03-10T04:40:00Z")).toISOString()).toBe(
      "2026-03-10T05:30:00.000Z",
    );
  });

  it("skips a half-hour daylight saving gap", () => {
    vi.stubEnv("TZ", "Australia/Lord_Howe");
    // 01:10 local before 02:00 jumps to 02:30; suggest 03:00, not 02:30.
    expect(nextLocalHour(Date.parse("2026-10-03T14:40:00Z")).toISOString()).toBe(
      "2026-10-03T16:00:00.000Z",
    );
  });

  it("stays in the future while the clock repeats two hours", () => {
    vi.stubEnv("TZ", "Antarctica/Troll");
    // 03:00 went back to 01:00 ten minutes ago; the first 02:00 has already passed.
    expect(nextLocalHour(Date.parse("2026-10-25T01:10:00Z")).toISOString()).toBe(
      "2026-10-25T02:00:00.000Z",
    );
  });
});

describe("scheduleTimeZoneLabel", () => {
  it("labels each run with its own seasonal offset and falls back to the generic name", () => {
    const zone = "America/Los_Angeles";
    expect(scheduleTimeZoneLabel(zone, "2026-01-15T17:00:00Z")).toBe("PST");
    expect(scheduleTimeZoneLabel(zone, "2026-07-15T17:00:00Z")).toBe("PDT");
    expect(scheduleTimeZoneLabel(zone)).toBe("PT");
    expect(scheduleTimeZoneLabel(zone, "2026-01-16T17:00:00Z")).toBe("PST");
  });
});
