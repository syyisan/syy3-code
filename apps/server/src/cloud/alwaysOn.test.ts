import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerActivation } from "../serverActivation.ts";
import {
  classifyAlwaysOn,
  layerUptimeRecorder,
  readAlwaysOn,
  recordUptime,
  type UptimeHistory,
} from "./alwaysOn.ts";

const SLOT = 5 * 60_000;
const DAY = 288;
// 2026-08-01.
const NOW_SLOT = Date.UTC(2026, 7, 1) / SLOT;
const NOW = NOW_SLOT * SLOT;

/** A history that answered `answered[n]` slots in the day that ended `n` days before this slot. */
const history = (answered: ReadonlyArray<number>): UptimeHistory => ({
  since: NOW_SLOT - DAY * answered.length,
  slots: answered
    .flatMap((count, day) =>
      Array.from({ length: count }, (_, index) => NOW_SLOT - 1 - DAY * day - index),
    )
    .toSorted((left, right) => left - right),
});

describe("classifyAlwaysOn", () => {
  it.each([
    { name: "a server back after two days off", answered: [288, 0, 0], expected: false },
    { name: "the 22 hour boundary", answered: [264, 264, 263], expected: true },
    { name: "one day below the boundary twice", answered: [263, 263, 288], expected: false },
    { name: "one measured day", answered: [288], expected: undefined },
    { name: "two measured days that disagree", answered: [288, 0], expected: undefined },
  ])("$name", ({ answered, expected }) => {
    expect(classifyAlwaysOn(history(answered), NOW)).toBe(expected);
  });

  const at = (days: number) => NOW + days * DAY * SLOT;
  /** Two days and one check, every five minutes. */
  const twoDays = () => {
    let recorded: UptimeHistory | null = null;
    for (let slot = 0; slot <= DAY * 2; slot++)
      recorded = recordUptime(recorded, NOW + slot * SLOT);
    return recorded!;
  };

  it("builds a history that classifies from recorded checks", () => {
    const awake = twoDays();
    expect(recordUptime(awake, at(2) + 1)).toBe(awake);
    // The slot whose check may still be running does not count.
    expect(classifyAlwaysOn(awake, at(2) - SLOT)).toBeUndefined();
    expect(classifyAlwaysOn(awake, at(2))).toBe(true);
    expect(classifyAlwaysOn(awake, at(3))).toBe(true);
    expect(classifyAlwaysOn(awake, at(4))).toBe(false);
    // Slots older than three days are dropped.
    expect(recordUptime(awake, at(6))?.slots).toEqual([NOW_SLOT + DAY * 6]);
  });

  it("starts over when the clock comes back from the future", () => {
    const ahead = recordUptime(twoDays(), at(30));
    const back = recordUptime(ahead, at(2) + SLOT)!;
    expect(back).toEqual({ since: NOW_SLOT + DAY * 2 + 1, slots: [NOW_SLOT + DAY * 2 + 1] });
    expect(classifyAlwaysOn(back, at(2) + SLOT)).toBeUndefined();
  });

  it("keeps its history over a small clock correction", () => {
    const corrected = recordUptime(twoDays(), at(2) - 12 * SLOT)!;
    expect(corrected.since).toBe(NOW_SLOT);
    expect(corrected.slots).toHaveLength(DAY * 2 - 12 + 1);
  });

  it("records nothing while the clock is not set", () => {
    const awake = twoDays();
    expect(recordUptime(null, SLOT)).toBeNull();
    expect(recordUptime(awake, SLOT)).toBe(awake);
  });
});

describe("layerUptimeRecorder", () => {
  const makeSecrets = () => {
    const files = new Map<string, Uint8Array>();
    let writes = 0;
    const secrets = ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromUndefinedOr(files.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          writes++;
          files.set(name, value);
        }),
      create: () => Effect.die("unused"),
      getOrCreateRandom: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
    });
    return {
      secrets,
      writes: () => writes,
      recorder: layerUptimeRecorder.pipe(
        Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secrets)),
      ),
    };
  };

  it.effect("measures a running server without T3 Connect, across a restart and a sleep", () =>
    Effect.gen(function* () {
      const { secrets, recorder } = makeSecrets();
      yield* TestClock.setTime(NOW);
      const run = Effect.fnUntraced(function* (hours: number) {
        yield* Effect.scoped(
          Layer.build(recorder).pipe(Effect.andThen(TestClock.adjust(`${hours} hours`))),
        );
      });
      yield* run(24);
      expect(yield* readAlwaysOn(secrets)).toBeUndefined();
      yield* run(25);
      expect(yield* readAlwaysOn(secrets)).toBe(true);
      // The machine sleeps: nothing runs, and the days it missed count against it.
      yield* TestClock.adjust("48 hours");
      expect(yield* readAlwaysOn(secrets)).toBe(false);
      yield* run(49);
      expect(yield* readAlwaysOn(secrets)).toBe(true);
    }),
  );

  it.effect("records nothing on a standby server until it takes over", () =>
    Effect.gen(function* () {
      const { writes, recorder } = makeSecrets();
      yield* TestClock.setTime(NOW);
      const activated = yield* Deferred.make<void>();
      yield* Layer.build(recorder).pipe(
        Effect.provideService(ServerActivation, Deferred.await(activated)),
      );
      yield* TestClock.adjust("1 hour");
      expect(writes()).toBe(0);
      yield* Deferred.succeed(activated, undefined);
      yield* TestClock.adjust("1 hour");
      expect(writes()).toBe(13);
    }),
  );
});
