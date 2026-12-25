import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

it.effect("computes once, then answers from memory until the ttl lapses", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1),
      "60 seconds",
    );

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("59 seconds");
    assert.equal(yield* read, 1);
    assert.equal(yield* Ref.get(calls), 1);
  }),
);

it.effect("serves the stale value while one background refresh replaces it", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const refreshed = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Effect.gen(function* () {
        const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
        if (call > 1) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          yield* Deferred.succeed(refreshed, yield* Effect.fiber);
        }
        return call;
      }),
      "60 seconds",
    );

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("61 seconds");
    // The refresh is blocked, yet callers are answered immediately and only
    // one refresh starts however many callers arrive.
    assert.equal(yield* read, 1);
    assert.equal(yield* read, 1);
    yield* Deferred.await(started);
    assert.equal(yield* Ref.get(calls), 2);
    // A caller served the stale value can wait for the refresh it started.
    const waiting = yield* settled.pipe(Effect.forkChild({ startImmediately: true }));
    assert.isUndefined(waiting.pollUnsafe());

    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(waiting), 2);
    yield* Fiber.await(yield* Deferred.await(refreshed));
    assert.equal(yield* read, 2);
    assert.equal(yield* settled, 2);
    assert.equal(yield* Ref.get(calls), 2);
  }),
);

it.effect("shares one first scan that an interrupted caller does not cancel", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(started, undefined)),
        Effect.tap(() => Deferred.await(release)),
      ),
      "60 seconds",
    );

    // A connect that times out or disconnects mid-scan leaves the scan running.
    const interrupted = yield* read.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(interrupted);

    const next = yield* read.pipe(Effect.forkChild);
    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(next), 1);
    assert.equal(yield* Ref.get(calls), 1);
  }),
);

it.effect("starts over after a failed first scan", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.filterOrElse(
          (call) => call !== 1,
          () => Effect.die("probe crashed"),
        ),
      ),
      "60 seconds",
    );

    assert.isTrue(Exit.isFailure(yield* Effect.exit(read)));
    assert.equal(yield* read, 2);
  }),
);

it.effect("abandons a hung refresh so a later call can start another", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const started = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const interrupted = yield* Deferred.make<void>();
    const refreshed = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.flatMap((call) =>
          call === 2
            ? Effect.fiber.pipe(
                Effect.flatMap((fiber) => Deferred.succeed(started, fiber)),
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              )
            : Effect.succeed(call).pipe(
                Effect.tap(() =>
                  call === 3
                    ? Effect.fiber.pipe(
                        Effect.flatMap((fiber) => Deferred.succeed(refreshed, fiber)),
                      )
                    : Effect.void,
                ),
              ),
        ),
      ),
      "60 seconds",
    );

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("61 seconds");
    assert.equal(yield* read, 1);
    yield* Deferred.await(started);
    assert.equal(yield* Ref.get(calls), 2);
    const waiting = yield* settled.pipe(Effect.forkChild({ startImmediately: true }));

    // The hung refresh times out, releasing the claim for the next caller.
    yield* TestClock.adjust("30 seconds");
    yield* Deferred.await(interrupted);
    // Its waiter keeps the stale value rather than hanging.
    assert.equal(yield* Fiber.join(waiting), 1);
    yield* Fiber.await(yield* Deferred.await(started));
    assert.equal(yield* read, 1);
    yield* Fiber.await(yield* Deferred.await(refreshed));
    assert.equal(yield* Ref.get(calls), 3);
    assert.equal(yield* read, 3);
  }),
);

it.effect("interrupts a background refresh when the owning scope closes", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const scope = yield* Scope.make();
    const calls = yield* Ref.make(0);
    const { read } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.filterOrElse(
          (call) => call === 1,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        ),
      ),
      "60 seconds",
    ).pipe(Scope.provide(scope));

    yield* read;
    yield* TestClock.adjust("61 seconds");
    yield* read;
    yield* Deferred.await(started);
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.await(interrupted);
  }),
);

it.effect("refresh joins the scan in flight instead of starting another", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const cached = yield* makeStaleWhileRevalidate(
      Effect.gen(function* () {
        const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
        if (call === 2) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }
        return call;
      }),
      "60 seconds",
    );

    assert.equal(yield* cached.read, 1);
    const first = yield* cached.refresh.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    const second = yield* cached.refresh.pipe(Effect.forkChild({ startImmediately: true }));
    // A read meanwhile is answered from the cache, as during a background refresh.
    assert.equal(yield* cached.read, 1);

    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(first), 2);
    assert.equal(yield* Fiber.join(second), 2);
    assert.equal(yield* Ref.get(calls), 2);
    assert.equal(yield* cached.refresh, 3);
  }),
);

it.effect("refresh answers with the kept value when its scan hangs", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const started = yield* Deferred.make<void>();
    const cached = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.tap((call) =>
          call === 2
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        ),
      ),
      "60 seconds",
    );

    assert.equal(yield* cached.read, 1);
    const refreshing = yield* cached.refresh.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    yield* TestClock.adjust("30 seconds");
    assert.equal(yield* Fiber.join(refreshing), 1);
    assert.equal(yield* cached.refresh, 3);
  }),
);

it.effect("spaces repeated refreshes by the cooldown, and each still answers from a new scan", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const cached = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1),
      "60 seconds",
      "3 seconds",
    );

    assert.equal(yield* cached.read, 1);
    const first = yield* cached.refresh.pipe(Effect.forkChild({ startImmediately: true }));
    const second = yield* cached.refresh.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Ref.get(calls), 1);
    assert.equal(yield* cached.read, 1);

    yield* TestClock.adjust("1 second");
    assert.equal(yield* Fiber.join(first), 2);
    assert.equal(yield* Fiber.join(second), 2);
    assert.equal(yield* Ref.get(calls), 2);

    yield* TestClock.adjust("3 seconds");
    assert.equal(yield* cached.refresh, 3);
  }),
);

it.effect("a settled read claims an expired refresh and waits for that one attempt", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(
        Effect.filterOrElse(
          (call) => call !== 2,
          () => Effect.die("probe crashed"),
        ),
      ),
      "60 seconds",
    );

    assert.equal(yield* settled, 1);
    assert.equal(yield* read, 1);
    yield* TestClock.adjust("61 seconds");
    // A failed refresh keeps the stale value without retrying in a loop.
    assert.equal(yield* settled, 1);
    assert.equal(yield* Ref.get(calls), 2);
    assert.equal(yield* settled, 3);
    assert.equal(yield* read, 3);
    assert.equal(yield* Ref.get(calls), 3);
  }),
);

it.effect("closing the scope releases a settled read waiting on a refresh", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const calls = yield* Ref.make(0);
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1),
      "60 seconds",
    ).pipe(Scope.provide(scope));

    assert.equal(yield* read, 1);
    yield* TestClock.adjust("61 seconds");
    const waiting = yield* settled.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Scope.close(scope, Exit.void);
    assert.equal(yield* Fiber.join(waiting), 1);
  }),
);

it.effect("closing the scope releases callers of a first scan and starts no new one", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const calls = yield* Ref.make(0);
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
      "60 seconds",
    ).pipe(Scope.provide(scope));

    const waiting = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Scope.close(scope, Exit.void);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)));
    const scans = yield* Ref.get(calls);
    assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(settled)));
    assert.equal(yield* Ref.get(calls), scans);
  }),
);

it.effect("a settled read after the scope closed answers with the kept value", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const calls = yield* Ref.make(0);
    const { read, settled } = yield* makeStaleWhileRevalidate(
      Ref.updateAndGet(calls, (count) => count + 1),
      "60 seconds",
    ).pipe(Scope.provide(scope));

    assert.equal(yield* read, 1);
    yield* Scope.close(scope, Exit.void);
    yield* TestClock.adjust("61 seconds");
    assert.equal(yield* settled, 1);
    assert.equal(yield* Ref.get(calls), 1);
  }),
);
