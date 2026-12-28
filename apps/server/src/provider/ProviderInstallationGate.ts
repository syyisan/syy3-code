// @effect-diagnostics nodeBuiltinImport:off - Paths are built for a named platform.
import * as NodePath from "node:path";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { fileInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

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

/** One driver's CLI at one location; a `null` location matches the driver's CLI anywhere. */
export interface Installation {
  readonly provider: string;
  readonly location: string | null;
  /** Where every OS user who can replace this installation can also lock it. */
  readonly sharedFolder?: string | undefined;
}

/** An installation an update replaces, which always has a location. */
export type LocatedInstallation = Installation & { readonly location: string };

/** Tells other T3 servers on this machine that an installation is being replaced. */
export interface InstallingMarker {
  readonly isInstalling: (installation: Installation) => Effect.Effect<boolean>;
  readonly hold: (installation: LocatedInstallation) => Effect.Effect<void, never, Scope.Scope>;
}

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
     * Runs an installation update after the instances' in-flight work, excluding new work. Naming
     * the `installation` also holds back new work on other T3 servers on this machine. Work
     * still running after `drainTimeout` runs `onTimeout` instead, and new work goes on.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation?: LocatedInstallation | null,
      options?: {
        readonly drainTimeout: Duration.Input;
        readonly onTimeout: Effect.Effect<A, E, R>;
      },
    ) => Effect.Effect<A, E, R>;
    /** Whether an installer this server did not start is replacing the instance's installation. */
    readonly isInstallingElsewhere: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
    /** Names the installation an instance runs, so `execute` can wait for another server's update. */
    readonly setInstallationResolver: (
      resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
    ) => Effect.Effect<void>;
  }
>()("t3/provider/ProviderInstallationGate") {}

type MaintenanceIdentity = Pick<
  ProviderMaintenanceCapabilities,
  "provider" | "update" | "commandPath"
>;

/**
 * The folder npm replaces packages in. Several OS users can share one, and npm does not lock it.
 * The other installers write to the user's home, or lock their own files (Homebrew).
 */
export const sharedInstallFolder = (
  update: ProviderMaintenanceCapabilities["update"],
  platform = HostProcess.Platform.defaultValue(),
): string | undefined => {
  if (!update?.lockKey.startsWith("npm-global:")) return undefined;
  const flag = update.args.indexOf("--prefix");
  const prefix = flag < 0 ? undefined : update.args[flag + 1];
  if (prefix === undefined) return undefined;
  return platform === "win32"
    ? NodePath.win32.join(prefix, "node_modules")
    : NodePath.posix.join(prefix, "lib", "node_modules");
};

// Keyed by driver, not package: a driver whose version probe fails cannot name its package.
const installation = <Location extends string | null>(
  capabilities: MaintenanceIdentity,
  location: Location,
) => ({
  provider: capabilities.provider,
  location,
  sharedFolder: sharedInstallFolder(capabilities.update),
});

/** The installation a command update replaces, named as the resolver names its command. */
export const installingIdentity = (capabilities: MaintenanceIdentity): LocatedInstallation | null =>
  capabilities.update
    ? installation(capabilities, capabilities.commandPath ?? capabilities.update.lockKey)
    : null;

/**
 * The installation an instance launches. A CLI not found now may be one an update is replacing, so
 * it waits on that package at any location: its launch would fail anyway.
 */
export const launchedInstallation = (
  capabilities: MaintenanceIdentity &
    Pick<ProviderMaintenanceCapabilities, "managedUpdate" | "installPath" | "interruptedInstall">,
): Installation | null => {
  // Its folder is known from what the installer moved aside, but not the name the installer uses.
  if (capabilities.interruptedInstall) return installation(capabilities, null);
  if (capabilities.commandPath !== undefined) {
    return installation(capabilities, capabilities.commandPath);
  }
  const found =
    capabilities.update !== null ||
    capabilities.managedUpdate !== undefined ||
    capabilities.installPath !== undefined;
  return found ? installingIdentity(capabilities) : installation(capabilities, null);
};

export const make = (marker: InstallingMarker) => {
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
  let resolveInstallation = (_instanceId: ProviderInstanceId): Effect.Effect<Installation | null> =>
    Effect.succeed(null);

  const ownInstalls = new Set<LocatedInstallation>();
  const holdMarker = (installation: LocatedInstallation) =>
    Effect.acquireRelease(
      Effect.sync(() => void ownInstalls.add(installation)),
      () => Effect.sync(() => void ownInstalls.delete(installation)),
    ).pipe(Effect.andThen(marker.hold(installation)));

  const isInstallingElsewhere = Effect.fn("ProviderInstallationGate.isInstallingElsewhere")(
    function* (instanceId: ProviderInstanceId) {
      const installation = yield* resolveInstallation(instanceId);
      if (installation === null || !(yield* marker.isInstalling(installation))) return false;
      return !Array.from(ownInstalls).some((own) => own.provider === installation.provider);
    },
  );

  // Waited for before taking a permit, so this server's own update can still drain its work.
  const awaitOtherServers = Effect.fn("ProviderInstallationGate.awaitOtherServers")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const installation = yield* resolveInstallation(instanceId);
    if (installation === null) return;
    yield* marker.isInstalling(installation).pipe(
      Effect.repeat({
        while: (installing) => installing,
        schedule: Schedule.spaced("1 second"),
      }),
    );
  });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    yield* awaitOtherServers(instanceId);
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermits(1)(effect);
  });

  const scan = Effect.fn("ProviderInstallationGate.scan")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    yield* awaitOtherServers(instanceId);
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.scans.withPermits(1)(effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation?: LocatedInstallation | null,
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
        // Marked only once this server's own work has drained, so other servers wait for the
        // install alone.
        if (installation) yield* holdMarker(installation);
        return yield* effect;
      }),
    );
  });

  const setInstallationResolver = (
    resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
  ) =>
    Effect.sync(() => {
      resolveInstallation = resolve;
    });

  return ProviderInstallationGate.of({
    execute,
    scan,
    update,
    isInstallingElsewhere,
    setInstallationResolver,
  });
};

export const layer = Layer.sync(ProviderInstallationGate, () => make(fileInstallingMarker()));
