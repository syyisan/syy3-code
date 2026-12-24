import { ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const inFlight = yield* gate
      .execute(
        INSTANCE_ID,
        Deferred.succeed(inFlightStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInFlight)),
          Effect.andThen(Effect.sync(() => log.push("in-flight work finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(inFlightStarted);
    // Starting immediately runs each fiber until it blocks: the update while draining in-flight
    // work, by which point it holds the turnstile, and later work at the gate.
    const update = yield* gate
      .update(
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("later work ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Fiber.join(later);

    assert.deepStrictEqual(log, ["in-flight work finished", "update ran", "later work ran"]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("releases the gate on drain timeout and never times out a started install", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const releaseInFlight = yield* Deferred.make<void>();
    const inFlight = yield* gate
      .execute(INSTANCE_ID, Deferred.await(releaseInFlight))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const options = { drainTimeout: "5 seconds", onTimeout: Effect.succeed("timed-out") } as const;

    const timedOut = yield* gate
      .update([INSTANCE_ID], Effect.succeed("ran"), options)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const queued = yield* gate
      .execute(INSTANCE_ID, Effect.succeed("later"))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(timedOut), "timed-out");
    assert.strictEqual(yield* Fiber.join(queued), "later");

    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    const install = yield* gate
      .update([INSTANCE_ID], Effect.sleep("1 minute").pipe(Effect.as("installed")), options)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(install), "installed");
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("an update outwaits a slow scan, which never overlaps the install", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const log: Array<string> = [];
    const scan = (name: string, length: Duration.Input) =>
      gate
        .scan(
          INSTANCE_ID,
          Effect.sleep(length).pipe(Effect.andThen(Effect.sync(() => log.push(name)))),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const update = gate
      .update(
        [INSTANCE_ID],
        Effect.sleep("1 minute").pipe(Effect.andThen(Effect.sync(() => log.push("installed")))),
        {
          drainTimeout: "5 seconds",
          onTimeout: Effect.sync(() => log.push("timed out")),
        },
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));

    yield* scan("first scan", "20 seconds");
    const updating = yield* update;
    const later = yield* scan("later scan", 0);
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(updating);
    yield* Fiber.join(later);
    assert.deepStrictEqual(log, ["first scan", "installed", "later scan"]);

    // A scan that hangs must not hold new work for good.
    yield* scan("stuck scan", "1 hour");
    const givingUp = yield* update;
    const work = yield* gate
      .execute(INSTANCE_ID, Effect.succeed("ran"))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(givingUp);
    assert.strictEqual(log.at(-1), "timed out");
    assert.strictEqual(yield* Fiber.join(work), "ran");
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);
