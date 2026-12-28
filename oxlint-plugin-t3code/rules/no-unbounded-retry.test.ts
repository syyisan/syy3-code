import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unbounded-retry");

describe("t3code/no-unbounded-retry", () => {
  rule.invalid(
    "reports a schedule that recurs forever",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry(Schedule.spaced("1 second")));
    `,
  );

  rule.invalid(
    "follows a const schedule in a policy object",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");

      export const program = connect.pipe(Effect.retry({ schedule: BACKOFF, while: () => true }));
    `,
  );

  rule.valid(
    "allows a count or duration bound",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const counted = connect.pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
      );
      export const limited = connect.pipe(
        Effect.retry(Schedule.exponential("100 millis").pipe(Schedule.upTo({ duration: "1 minute" }))),
      );
    `,
  );

  rule.valid(
    "allows a later timeout in the same pipeline",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(
        Effect.retry(Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
      export const dataFirst = Effect.retry(connect, Schedule.spaced("1 second")).pipe(
        Effect.timeout("30 seconds"),
      );
    `,
  );

  rule.invalid(
    "does not take a later argument of an unrelated call for a timeout",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      declare const first: <A>(a: A, b: unknown) => A;

      export const program = first(
        Effect.retry(connect, Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
    `,
  );

  rule.invalid(
    "reports a predicate with no schedule, which retries at once",
    `
      import * as Effect from "effect/Effect";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry({ while: () => true }));
    `,
  );

  rule.valid(
    "allows a predicate with a count",
    `
      import * as Effect from "effect/Effect";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry({ while: () => true, times: 3 }));
    `,
  );

  rule.invalid(
    "follows a const schedule through a pipe",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");

      export const program = connect.pipe(
        Effect.retry({ schedule: BACKOFF.pipe(Schedule.jittered) }),
      );
    `,
  );

  rule.valid(
    "allows a const schedule bounded where it is defined or where it is piped",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");
      const BOUNDED = BACKOFF.pipe(Schedule.upTo({ duration: "1 minute" }));

      export const here = connect.pipe(
        Effect.retry(BACKOFF.pipe(Schedule.upTo({ duration: "1 minute" }))),
      );
      export const there = connect.pipe(Effect.retry(BOUNDED.pipe(Schedule.jittered)));
    `,
  );

  rule.valid(
    "reads the count of a policy declared as const",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const POLICY = { times: 3, schedule: Schedule.spaced("2 seconds") } as const;

      export const program = connect.pipe(Effect.retry(POLICY));
    `,
  );

  rule.invalid(
    "reads an unbounded policy declared as const",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const POLICY = { schedule: Schedule.spaced("2 seconds") } as const;

      export const program = connect.pipe(Effect.retry(POLICY));
    `,
  );
});
