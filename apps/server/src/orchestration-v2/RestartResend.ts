import type * as EffectOutbox from "./EffectOutbox.ts";

/** A prompt whose start keeps crashing the server would otherwise be sent forever. */
export const MAX_RESENDS = 3;
// Counted from the first resend, so later restarts cannot extend it. An update restart finishes within a minute.
const MAX_USER_RESEND_AGE_MS = 5 * 60 * 1_000;
/** A user's first message, resent after a planned restart; others are resent without review. */
export const USER_RESEND_EFFECT_PREFIX = "effect:restart-resend-user:";

/**
 * Whether a user's resent first message may still be sent. Every send counts, including the
 * worker's own retries within one resend, and the deadline runs from the first resend. A clock
 * that moved back leaves the real age unknown, so that also refuses.
 */
export const userResendAllowed = (
  resends: ReadonlyArray<EffectOutbox.OrchestrationEffectV2>,
  nowMs: number,
  options: { readonly sending: boolean },
) => {
  const sends = resends.reduce((total, effect) => total + effect.attemptCount, 0);
  const elapsed =
    resends.length === 0
      ? 0
      : nowMs - Math.min(...resends.map((effect) => Date.parse(effect.createdAt)));
  // A claim counts itself before the worker asks.
  return (
    (options.sending ? sends <= MAX_RESENDS : sends < MAX_RESENDS) &&
    elapsed >= 0 &&
    elapsed <= MAX_USER_RESEND_AGE_MS
  );
};
