import { assert, it } from "@effect/vitest";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";

import {
  USAGE_LIMIT_MAX_BACKOFF_RETRIES,
  USAGE_LIMIT_RETRY_SLACK_MS,
  exhaustedWindowsResetMs,
  futureResetMs,
  planUsageLimitRetry,
} from "./usageLimitRetry.ts";

const NOW = Date.parse("2026-11-01T07:00:00.000Z");
const window = (overrides: Partial<ServerProviderUsageWindow>): ServerProviderUsageWindow => ({
  id: "session",
  kind: "session",
  label: "Session",
  usedPercent: 100,
  resetsAt: "2026-11-01T10:00:00.000Z",
  ...overrides,
});

it("only a reset time still ahead counts", () => {
  assert.isNull(futureResetMs(undefined, NOW));
  assert.isNull(futureResetMs(null, NOW));
  assert.isNull(futureResetMs("not a date", NOW));
  assert.isNull(futureResetMs("2026-11-01T07:00:00.000Z", NOW));
  assert.equal(futureResetMs("2026-11-01T07:00:01.000Z", NOW), NOW + 1_000);
});

it("a known reset time sets the retry and restarts the count", () => {
  assert.deepStrictEqual(
    planUsageLimitRetry({ resetMs: NOW + 3_600_000, attempts: 3, nowMs: NOW }),
    {
      retryAtMs: NOW + 3_600_000 + USAGE_LIMIT_RETRY_SLACK_MS,
      attempts: 0,
    },
  );
});

it("without a reset time the delay doubles to an hour and then gives up", () => {
  const delays = [];
  let attempts = 0;
  for (;;) {
    const plan = planUsageLimitRetry({ resetMs: null, attempts, nowMs: NOW });
    if (plan === null) break;
    delays.push((plan.retryAtMs - NOW) / 60_000);
    attempts = plan.attempts;
  }
  assert.deepStrictEqual(delays, [5, 10, 20, 40, 60]);
  assert.equal(attempts, USAGE_LIMIT_MAX_BACKOFF_RETRIES);
});

it("the last exhausted window that applies to the model decides", () => {
  const windows = [
    window({ id: "session", resetsAt: "2026-11-01T10:00:00.000Z" }),
    window({ id: "weekly", kind: "weekly", resetsAt: "2026-11-03T00:00:00.000Z" }),
    window({ id: "spare", usedPercent: 99, resetsAt: "2026-11-09T00:00:00.000Z" }),
    window({ id: "past", resetsAt: "2026-10-31T00:00:00.000Z" }),
    window({ id: "other", modelIds: ["gpt-5"], resetsAt: "2026-11-20T00:00:00.000Z" }),
  ];
  assert.equal(
    exhaustedWindowsResetMs(windows, "gpt-5.4", NOW),
    Date.parse("2026-11-03T00:00:00.000Z"),
  );
  assert.equal(
    exhaustedWindowsResetMs(windows, "gpt-5", NOW),
    Date.parse("2026-11-20T00:00:00.000Z"),
  );
  assert.isNull(exhaustedWindowsResetMs([window({ usedPercent: 50 })], "gpt-5.4", NOW));
  assert.isNull(exhaustedWindowsResetMs([], "gpt-5.4", NOW));
});
