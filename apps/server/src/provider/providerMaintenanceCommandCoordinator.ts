// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Update leases coordinate Node server processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { check, lock } from "proper-lockfile";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type {
  Installation,
  InstallingMarker,
  LocatedInstallation,
} from "./ProviderInstallationGate.ts";

export interface ProviderMaintenanceCommandCoordinatorShape<E> {
  readonly withCommandLock: <A, R>(input: {
    readonly targetKey: string;
    readonly lockKey: string;
    readonly onQueued?: Effect.Effect<void, E, R>;
    readonly run: Effect.Effect<A, E, R>;
  }) => Effect.Effect<A, E, R>;
}

class MachineLockError extends Schema.TaggedError<MachineLockError>()("MachineLockError", {
  held: Schema.Boolean,
  cause: Schema.Defect(),
}) {}

const platform = HostProcess.Platform.defaultValue();
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const lockDirectory = () => NodePath.join(NodeOS.tmpdir(), "t3code-provider-updates");

const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

/** @internal */
export const machineLockFile = (lockKey: string, directory = lockDirectory()) =>
  NodePath.join(directory, hash(lockKey));

// Windows has no cheap start time, so there a record stops counting before its PID is likely reused.
const UNIDENTIFIED_INSTALLER_MAX_MS = 60 * 60_000;

/** When a live process started, which tells it from a later one with its PID; `null` if unknown. */
const processStart = async (pid: number): Promise<string | null | undefined> => {
  if (platform === "linux") {
    try {
      const boot = await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8");
      const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
      // The name in parentheses can hold spaces; the state follows it, then 18 fields to the start.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" ? undefined : `${boot.trim()}:${fields[19]}`;
    } catch (cause) {
      return ["ENOENT", "ESRCH"].includes((cause as { code?: string }).code ?? "")
        ? undefined
        : null;
    }
  }
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if ((cause as { code?: unknown }).code === "ESRCH") return undefined;
  }
  if (platform === "win32") return null;
  return await execFile("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).then(
    ({ stdout }) => stdout.trim() || undefined,
    () => null,
  );
};

const installerFile = (lockedFile: string) => `${lockedFile}.installer`;

/** Whether an installer recorded beside this lock still runs, though its server may be gone. */
const installerRuns = async (lockedFile: string) => {
  try {
    const file = installerFile(lockedFile);
    const [pid, recorded] = (await NodeFSP.readFile(file, "utf8")).split("\n");
    if (!(Number(pid) > 1)) return false;
    const started = await processStart(Number(pid));
    if (started === undefined) return false;
    if (started !== null && recorded) return started === recorded;
    return Date.now() - (await NodeFSP.stat(file)).mtimeMs < UNIDENTIFIED_INSTALLER_MAX_MS;
  } catch {
    return false;
  }
};

// Other T3 servers on this machine can run the same installation's updater; one replacing its own
// files makes the other's spawn or capability check fail. Without a usable lock directory, run anyway.
/** @internal */
export const withMachineLock = <A, E, R>(
  lockKey: string,
  run: Effect.Effect<A, E, R>,
  directory = lockDirectory(),
): Effect.Effect<A, E, R> => {
  const file = machineLockFile(lockKey, directory);
  const acquire = Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(directory, { recursive: true });
        const release = await lock(file, {
          realpath: false,
          stale: 60_000,
          update: 10_000,
          onCompromised: () => {},
        });
        // A server that exits mid-install leaves its installer running without the lock.
        if (await installerRuns(file)) {
          await release().catch(() => undefined);
          throw Object.assign(new Error("An installer is still running"), { code: "ELOCKED" });
        }
        return release;
      },
      catch: (cause) =>
        new MachineLockError({
          held: (cause as { code?: unknown } | null)?.code === "ELOCKED",
          cause,
        }),
    }),
    // A compromised lease rejects on release; the update has already finished by then.
    (release) => Effect.promise(() => release().catch(() => undefined)),
  ).pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- lock wait: retries only while another server holds the update lock; ends when it is released or its lease goes stale
    Effect.retry({ while: (error) => error.held, schedule: Schedule.spaced("1 second") }),
    Effect.catch((error) =>
      Effect.logWarning("Could not lock provider update across servers", {
        lockKey,
        cause: String(error.cause),
      }),
    ),
  );
  return Effect.scoped(acquire.pipe(Effect.andThen(run)));
};

const WORK_LEASE_PREFIX = "work-";
const WORK_LEASE_STALE_MS = 60_000;

/**
 * Held while this server has active work, so other T3 servers on this machine can see it. `lost`
 * ends if the lease is lost, as after a suspend longer than its stale window.
 */
export const workLease = Effect.fn("providerMaintenanceCommandCoordinator.workLease")(function* (
  directory = lockDirectory(),
) {
  let onLost = () => {};
  const lost = new Promise<void>((resolve) => {
    onLost = resolve;
  });
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(directory, { recursive: true });
        return await lock(NodePath.join(directory, WORK_LEASE_PREFIX + NodeCrypto.randomUUID()), {
          realpath: false,
          stale: WORK_LEASE_STALE_MS,
          update: 10_000,
          onCompromised: () => onLost(),
        });
      },
      catch: (cause) => new MachineLockError({ held: false, cause }),
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );
  return { lost: Effect.promise(() => lost) };
});

/**
 * Whether any T3 server on this machine, this one included, holds a live work lease. A missing
 * directory means none has published work; a lease or directory that cannot be read counts as work.
 */
export const machineHasWork = (directory = lockDirectory()) =>
  Effect.promise(() =>
    NodeFSP.readdir(directory).catch((cause: { readonly code?: unknown } | null) =>
      cause?.code === "ENOENT" ? [] : null,
    ),
  ).pipe(
    Effect.flatMap((names) =>
      names === null
        ? Effect.succeed([true])
        : Effect.forEach(
            names.filter((name) => name.startsWith(WORK_LEASE_PREFIX)),
            (name) =>
              Effect.promise(() =>
                check(NodePath.join(directory, name.replace(/\.lock$/, "")), {
                  realpath: false,
                  stale: WORK_LEASE_STALE_MS,
                }).catch(() => true),
              ),
            { concurrency: 8 },
          ),
    ),
    Effect.map((live) => live.includes(true)),
  );

export const makeProviderMaintenanceCommandCoordinator = Effect.fn(
  "makeProviderMaintenanceCommandCoordinator",
)(function* <E>(input: { readonly makeAlreadyRunningError: (targetKey: string) => E }) {
  const runningTargetsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const locks = yield* KeyedLock.make<string>();

  const acquireTarget = Effect.fn("acquireTarget")(function* (targetKey: string) {
    return yield* Ref.modify(runningTargetsRef, (runningTargets) => {
      if (runningTargets.has(targetKey)) {
        return [false, runningTargets] as const;
      }
      const next = new Set(runningTargets);
      next.add(targetKey);
      return [true, next] as const;
    });
  });

  const releaseTarget = (targetKey: string) =>
    Ref.update(runningTargetsRef, (runningTargets) => {
      const next = new Set(runningTargets);
      next.delete(targetKey);
      return next;
    });

  const withCommandLock: ProviderMaintenanceCommandCoordinatorShape<E>["withCommandLock"] =
    Effect.fn("providerMaintenanceCommandCoordinator.withCommandLock")(function* ({
      targetKey,
      lockKey,
      onQueued,
      run,
    }) {
      return yield* Effect.acquireUseRelease(
        acquireTarget(targetKey),
        (acquired) =>
          acquired
            ? (onQueued ?? Effect.void).pipe(
                Effect.andThen(locks.withLock(lockKey, withMachineLock(lockKey, run))),
              )
            : Effect.fail(input.makeAlreadyRunningError(targetKey)),
        (acquired) => (acquired ? releaseTarget(targetKey) : Effect.void),
      );
    });

  return {
    withCommandLock,
  } satisfies ProviderMaintenanceCommandCoordinatorShape<E>;
});

const INSTALLING_STALE_MS = 20_000;

const installingPrefix = (installation: Installation) =>
  `installing-${hash(installation.provider)}-`;
const installingFile = (directory: string, installation: LocatedInstallation) =>
  NodePath.join(directory, `${installingPrefix(installation)}${hash(installation.location)}`);

/**
 * Keeps an update's lock and its installing marker held for as long as the installer runs, even
 * after this server and its lock files' heartbeats are gone.
 */
export const recordInstaller = Effect.fn("providerMaintenanceCommandCoordinator.recordInstaller")(
  function* (input: {
    readonly pid: number;
    readonly lockKey: string;
    readonly installation: LocatedInstallation | null;
    readonly directory?: string;
  }) {
    if (input.pid < 2) return;
    const directory = input.directory ?? lockDirectory();
    const files = [
      machineLockFile(input.lockKey, directory),
      ...(input.installation === null ? [] : [installingFile(directory, input.installation)]),
    ].map(installerFile);
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const started = await processStart(input.pid);
        if (started === undefined) return;
        const contents = `${input.pid}\n${started ?? ""}`;
        await NodeFSP.mkdir(directory, { recursive: true });
        await Promise.all(files.map((file) => NodeFSP.writeFile(file, contents)));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a running provider installer", { cause }),
        ),
      ),
      () =>
        Effect.promise(() =>
          Promise.all(files.map((file) => NodeFSP.rm(file, { force: true }).catch(() => {}))),
        ),
    );
  },
);

/** Tells other T3 servers on this machine, through lock files, that an installation is replaced. */
export const fileInstallingMarker = (directory = lockDirectory()): InstallingMarker => {
  const file = (installation: LocatedInstallation) => installingFile(directory, installation);
  // A marker that cannot be read is not waited for: an unusable directory must not stop sessions.
  const isHeld = (lockedFile: string) =>
    Effect.promise(
      async () =>
        (await check(lockedFile, { realpath: false, stale: INSTALLING_STALE_MS }).catch(
          () => false,
        )) || (await installerRuns(lockedFile)),
    );
  return {
    isInstalling: (installation) => {
      const { location } = installation;
      if (location !== null) return isHeld(file({ ...installation, location }));
      return Effect.promise(() => NodeFSP.readdir(directory).catch(() => [])).pipe(
        Effect.flatMap((names) =>
          Effect.forEach(
            new Set(
              names
                .filter((name) => name.startsWith(installingPrefix(installation)))
                .map((name) => name.replace(/\.(?:lock|installer)$/, "")),
            ),
            (name) => isHeld(NodePath.join(directory, name)),
            { concurrency: 4 },
          ),
        ),
        Effect.map((held) => held.includes(true)),
      );
    },
    hold: (installation) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          try {
            await NodeFSP.mkdir(directory, { recursive: true });
            return await lock(file(installation), {
              realpath: false,
              stale: INSTALLING_STALE_MS,
              update: 5_000,
              onCompromised: () => {},
            });
          } catch {
            return null;
          }
        }),
        (release) =>
          release === null ? Effect.void : Effect.promise(() => release().catch(() => undefined)),
      ).pipe(Effect.asVoid),
  };
};
