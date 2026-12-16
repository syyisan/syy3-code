import type { ProviderInstanceId, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Added to a reset time so the retry lands after the provider has actually refilled. */
export const USAGE_LIMIT_RETRY_SLACK_MS = 30_000;
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** Retries chosen without any known reset time before the run is recorded as failed. */
export const USAGE_LIMIT_MAX_BACKOFF_RETRIES = 5;

/** The usage windows the server last read for a provider instance; empty when unknown. */
export class ScheduledTaskUsageLimitWindows extends Context.Reference<
  (instanceId: ProviderInstanceId) => Effect.Effect<ReadonlyArray<ServerProviderUsageWindow>>
>("t3/scheduledTasks/ScheduledTaskUsageLimitWindows", {
  defaultValue: () => () => Effect.succeed([]),
}) {}

/** A reset time that is still ahead, in epoch milliseconds. */
export function futureResetMs(resetAt: string | null | undefined, nowMs: number): number | null {
  if (resetAt == null) return null;
  const ms = Date.parse(resetAt);
  return Number.isFinite(ms) && ms > nowMs ? ms : null;
}

/** Every exhausted window that applies to `model` blocks it, so the last to refill decides. */
export function exhaustedWindowsResetMs(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  model: string,
  nowMs: number,
): number | null {
  let latest: number | null = null;
  for (const window of windows) {
    if (window.usedPercent < 100) continue;
    if (window.modelIds !== undefined && !window.modelIds.includes(model)) continue;
    const resetMs = futureResetMs(window.resetsAt, nowMs);
    if (resetMs !== null && (latest === null || resetMs > latest)) latest = resetMs;
  }
  return latest;
}

/**
 * The retry for a run that hit a usage limit: at the reset time when one is known, else after a
 * growing delay up to a fixed number of times. Null means stop retrying and record the failure.
 */
export function planUsageLimitRetry(input: {
  readonly resetMs: number | null;
  readonly attempts: number;
  readonly nowMs: number;
}): { readonly retryAtMs: number; readonly attempts: number } | null {
  if (input.resetMs !== null) {
    return { retryAtMs: input.resetMs + USAGE_LIMIT_RETRY_SLACK_MS, attempts: 0 };
  }
  const attempts = input.attempts + 1;
  if (attempts > USAGE_LIMIT_MAX_BACKOFF_RETRIES) return null;
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
  return { retryAtMs: input.nowMs + delay, attempts };
}
