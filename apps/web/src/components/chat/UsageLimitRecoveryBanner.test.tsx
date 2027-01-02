import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/client-runtime/state/thread-settled";
import { RunId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

// Times follow the host locale unless the desktop bridge names one; the expectations are English.
vi.hoisted(() =>
  vi.stubGlobal("window", {
    addEventListener: () => {},
    desktopBridge: { getSystemLocale: () => "en-US" },
  }),
);

const stoppedAt = new Date(2026, 9, 20, 12, 0);

function bannerItem(resetAt: Date, timestampFormat: TimestampFormat = "24-hour") {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    isRetry: false,
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  });
}

describe("usageLimitRecoveryBannerItem", () => {
  it.each([
    ["12-hour", "Resets 5:30 PM"],
    ["24-hour", "Resets 17:30"],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 20, 17, 30), timestampFormat).description).toBe(expected);
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 21, 17, 30)).description).toBe("Resets tomorrow at 17:30");
  });

  it("uses past-tense copy after the reset time has passed", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    {
      using _before = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 14, 57).getTime());
      expect(bannerItem(resetAt).description).toBe("Resets 15:00");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(bannerItem(resetAt).description).toBe("Reset 15:00");
    }
  });

  it.each([
    [new Date(2026, 9, 20, 14, 0), "Resets 15:00; resumes after you wake the thread"],
    [new Date(2026, 9, 20, 15, 14), "Reset 15:00; resumes after you wake the thread"],
  ])("waits for a manual wake while snoozed indefinitely (at %s)", (now, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    const runId = RunId.make("run-1");
    const resetAt = new Date(2026, 9, 20, 15, 0).toISOString();
    const item = usageLimitRecoveryBannerItem({
      runId,
      errorCode: null,
      resetAt,
      isRetry: false,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
      recovery: { runId, resetAt, autoResume: true },
      timestampFormat: "24-hour",
      onChange: async () => {},
    });
    expect(item.description).toBe(expected);
  });

  it("keeps Resumes copy until a later snooze wake time, then falls back to Reset", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    const snoozedUntil = new Date(2026, 9, 20, 16, 0);
    const runId = RunId.make("run-1");
    const makeScheduled = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: resetAt.toISOString(),
        isRetry: false,
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: snoozedUntil.toISOString(),
        recovery: {
          runId,
          resetAt: resetAt.toISOString(),
          autoResume: true,
        },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _between = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(makeScheduled().description).toBe("Resumes 16:00");
    }
    {
      using _afterSnooze = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 16, 5).getTime());
      expect(makeScheduled().description).toBe("Reset 15:00");
    }
  });

  it("says it is waiting to retry once a refused resume's retry time has passed", () => {
    const runId = RunId.make("run-1");
    // The server's retry time for a refused continuation is not the provider's reset.
    const retryAt = new Date(2026, 9, 20, 12, 2);
    const makeRetry = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: retryAt.toISOString(),
        isRetry: true,
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: null,
        recovery: { runId, resetAt: retryAt.toISOString(), autoResume: true },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _before = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
      expect(makeRetry().description).toBe("Resumes 12:02");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 12, 3).getTime());
      expect(makeRetry().description).toBe("Waiting to retry");
    }
  });
});
