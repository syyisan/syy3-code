import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
  readonly scans: Semaphore.Semaphore;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;
/** Scans end on their own, unlike a task someone is running, so an update outwaits a slow one. */
const SCAN_DRAIN_TIMEOUT = "1 minute";

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** `execute` for a short read, which does not count as work still running at `drainTimeout`. */
    readonly scan: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work. Work
     * still running after `drainTimeout` runs `onTimeout` instead, and new work goes on.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      options?: {
        readonly drainTimeout: Duration.Input;
        readonly onTimeout: Effect.Effect<A, E, R>;
      },
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstallationGate") {}

export const layer = Layer.sync(ProviderInstallationGate, () => {
  // Instances are few and configured, so their gates are kept for the server's lifetime.
  const gates = new Map<ProviderInstanceId, InstanceGate>();
  const gateFor = (instanceId: ProviderInstanceId) =>
    Effect.sync(() => {
      const existing = gates.get(instanceId);
      if (existing) return existing;
      const gate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
        scans: Semaphore.makeUnsafe(ROOM_PERMITS),
      };
      gates.set(instanceId, gate);
      return gate;
    });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermits(1)(effect);
  });

  const scan = Effect.fn("ProviderInstallationGate.scan")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.scans.withPermits(1)(effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly drainTimeout: Duration.Input;
      readonly onTimeout: Effect.Effect<A, E, R>;
    },
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        for (const gate of instanceGates) yield* gate.turnstile.takeScoped(1);
        const drain = (kind: "room" | "scans") =>
          Effect.forEach(instanceGates, (gate) => gate[kind].takeScoped(ROOM_PERMITS), {
            discard: true,
          });
        if (options === undefined) {
          yield* drain("room");
          yield* drain("scans");
        } else {
          const drained = yield* drain("room").pipe(
            Effect.timeoutOption(options.drainTimeout),
            Effect.flatMap((worked) =>
              Option.isNone(worked)
                ? Effect.succeedNone
                : drain("scans").pipe(Effect.timeoutOption(SCAN_DRAIN_TIMEOUT)),
            ),
          );
          if (Option.isNone(drained)) return yield* options.onTimeout;
        }
        return yield* effect;
      }),
    );
  });

  return ProviderInstallationGate.of({ execute, scan, update });
});
