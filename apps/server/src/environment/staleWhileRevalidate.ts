import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";

const REFRESH_TIMEOUT = Duration.seconds(30);

type Entry<A> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Scanning"; readonly scan: Deferred.Deferred<A> }
  | {
      readonly _tag: "Ready";
      readonly value: A;
      readonly expiresAtNanos: bigint;
      /** When the last scan ended, whatever its outcome; `cooldown` counts from here. */
      readonly scannedAtNanos: bigint;
      /** The refresh in flight; it resolves to the kept value when the scan fails. */
      readonly refresh: Deferred.Deferred<A> | null;
    };

// Shared scans survive caller cancellation; monotonic TTL bounds cache age.
// Warm reads return stale data while a scope-owned, bounded refresh runs.
export const makeStaleWhileRevalidate = <A>(discover: Effect.Effect<A>, ttl: Duration.Input) =>
  Effect.map(makeRefreshableStaleWhileRevalidate(discover, ttl), ({ read }) => read);

/**
 * As `makeStaleWhileRevalidate`, plus `refresh`: answer with a scan's result instead of the
 * cache. It joins the scan in flight if there is one, so callers cannot stack scans, and its
 * scan starts no sooner than `cooldown` after the last one ended. Callers wait that out rather
 * than get the old value, which they asked to have checked.
 */
export const makeRefreshableStaleWhileRevalidate = Effect.fn("StaleWhileRevalidate.make")(
  function* <A>(discover: Effect.Effect<A>, ttl: Duration.Input, cooldown: Duration.Input = 0) {
    const cooldownNanos = Duration.toNanosUnsafe(Duration.fromInputUnsafe(cooldown));
    const ttlNanos = Duration.toNanosUnsafe(Duration.fromInputUnsafe(ttl));
    const scope = yield* Effect.scope;
    const state = yield* Ref.make<Entry<A>>({ _tag: "Empty" });

    const settle = Effect.fn("StaleWhileRevalidate.settle")(function* (exit: Exit.Exit<A>) {
      const now = yield* Clock.monotonicTimeNanos;
      yield* Ref.update(state, (entry): Entry<A> =>
        Exit.isSuccess(exit)
          ? {
              _tag: "Ready",
              value: exit.value,
              expiresAtNanos: now + ttlNanos,
              scannedAtNanos: now,
              refresh: null,
            }
          : entry._tag === "Ready"
            ? { ...entry, scannedAtNanos: now, refresh: null }
            : { _tag: "Empty" },
      );
    });
    const fork = (scan: Effect.Effect<unknown>) =>
      scan.pipe(Effect.ignoreCause({ log: true }), Effect.interruptible, Effect.forkIn(scope));
    // No timeout here: without a kept value, giving up would fail every caller waiting on it.
    const firstScan = (scan: Deferred.Deferred<A>) =>
      fork(
        discover.pipe(
          Effect.onExit((exit) => settle(exit).pipe(Effect.andThen(Deferred.done(scan, exit)))),
        ),
      );
    const refreshScan = (scan: Deferred.Deferred<A>, stale: A, delayNanos: bigint) =>
      fork(
        discover.pipe(
          Effect.delay(Duration.nanos(delayNanos)),
          Effect.onExit((exit) =>
            settle(exit).pipe(
              Effect.andThen(
                Deferred.done(scan, Exit.isSuccess(exit) ? exit : Exit.succeed(stale)),
              ),
            ),
          ),
          Effect.timeoutOption(REFRESH_TIMEOUT),
        ),
      );

    // Untraced: a read is a cache lookup covered by its caller's span.
    const claim = Effect.fnUntraced(function* (wait: boolean) {
      const now = yield* Clock.monotonicTimeNanos;
      // Claiming a scan and starting it are one uninterruptible step: a caller
      // interrupted between them would leave a claimed scan that never runs.
      const result = yield* Ref.modify(
        state,
        (entry): readonly [readonly [Effect.Effect<unknown>, Effect.Effect<A>], Entry<A>] => {
          switch (entry._tag) {
            case "Empty": {
              const scan = Deferred.makeUnsafe<A>();
              return [[firstScan(scan), Deferred.await(scan)], { _tag: "Scanning", scan }];
            }
            case "Scanning":
              return [[Effect.void, Deferred.await(entry.scan)], entry];
            case "Ready": {
              const cached = Effect.succeed(entry.value);
              if (entry.refresh !== null) {
                return [[Effect.void, wait ? Deferred.await(entry.refresh) : cached], entry];
              }
              if (!wait && entry.expiresAtNanos > now) return [[Effect.void, cached], entry];
              const scan = Deferred.makeUnsafe<A>();
              const readyAtNanos = entry.scannedAtNanos + cooldownNanos;
              const delayNanos = readyAtNanos > now ? readyAtNanos - now : 0n;
              return [
                [refreshScan(scan, entry.value, delayNanos), wait ? Deferred.await(scan) : cached],
                { ...entry, refresh: scan },
              ];
            }
          }
        },
      ).pipe(
        Effect.flatMap(([start, result]) => Effect.as(start, result)),
        Effect.uninterruptible,
      );
      return yield* result;
    });
    return { read: claim(false), refresh: claim(true) };
  },
);
