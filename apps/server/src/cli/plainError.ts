import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";

/** True on an expected error whose message already says what to do; it prints without a stack. */
export const plainError = Symbol("t3/cli/plainError");

/** Reports on stderr, because stdout carries `--json` output. */
export const reportCliFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  if (Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(error)) return Effect.void;
  return error instanceof Error &&
    Predicate.hasProperty(error, plainError) &&
    error[plainError] === true
    ? Console.error(error.message)
    : Effect.logError(cause).pipe(Effect.provideService(References.LogToStderr, true));
};
