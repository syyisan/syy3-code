// @effect-diagnostics nodeBuiltinImport:off - the lease key needs Windows' native realpath, synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

const readLink = (target: string): string | undefined => {
  try {
    return NodeFS.readlinkSync(target);
  } catch {
    return undefined;
  }
};

// Windows answers `C:\$Extend\$Deleted\...` for a folder deleted while the call has it open. That
// would be a lease of its own, taken before the removal is done, so only a repeated answer counts.
const nativeRealPath = (target: string): string => {
  let resolved = NodeFS.realpathSync.native(target);
  for (;;) {
    const again = NodeFS.realpathSync.native(target);
    if (again === resolved) return resolved;
    resolved = again;
  }
};

// A worktree cleanup removed has no real path, so its nearest existing parent supplies one.
const realPath = (target: string, linksLeft = 40): string => {
  for (const resolve of [nativeRealPath, NodeFS.realpathSync]) {
    try {
      return resolve(target);
    } catch {
      // Windows' native realpath also fails on some drives the JavaScript one can read.
    }
  }
  const parent = NodePath.dirname(target);
  if (parent === target) return target;
  // A link whose target was removed still names that folder, which a restore brings back.
  const linkedTo = linksLeft > 0 ? readLink(target) : undefined;
  return linkedTo === undefined
    ? NodePath.join(realPath(parent, linksLeft), NodePath.basename(target))
    : realPath(NodePath.resolve(realPath(parent, linksLeft), linkedTo), linksLeft - 1);
};

/**
 * One key for every spelling of a workspace path, linked parents and Windows letter case included,
 * whether or not the folder exists.
 */
export const workspaceKey = (cwd: string) =>
  Effect.map(HostProcess.isWindows, (isWindows) => {
    const resolved = realPath(cwd);
    return isWindows ? resolved.toLowerCase() : resolved;
  });

const withLeaseKey = <A, E, R>(
  cwd: string,
  run: (key: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.flatMap(workspaceKey(cwd), run);

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    key: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(key) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(key, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(key);
            }),
          ),
        );
    });
};

const workspaceLease = makeKeyedLease();
const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

/** Exclusive over the folder: for work that removes, recreates or rewrites it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withLeaseKey(cwd, (key) => workspaceLease(key, EXCLUSIVE, effect));

/** Waits out exclusive holders of the folder; shared holders never wait on each other. */
const withSharedWorkspaceLease = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(key, 1, effect);

// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withLeaseKey(cwd, (key) => withSharedWorkspaceLease(key, turnStartLease(key, EXCLUSIVE, effect)));

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withLeaseKey(cwd, (key) =>
    withSharedWorkspaceLease(
      key,
      checkoutLease(
        key,
        EXCLUSIVE,
        run((effect) => turnStartLease(key, 1, effect)),
      ),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withLeaseKey(cwd, (key) =>
    withSharedWorkspaceLease(key, turnStartLease(key, 1, checkoutLease(key, EXCLUSIVE, effect))),
  );

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withLeaseKey(cwd, (key) =>
    terminalLease(key, EXCLUSIVE, withSharedWorkspaceLease(key, turnStartLease(key, 1, effect))),
  );

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  readonly kind: "restore" | "turn-start" | "checkout" | "startup";
}

const EXCLUDED_KINDS: Record<Reservation["kind"], ReadonlyArray<Reservation["kind"]>> = {
  restore: ["restore", "turn-start"],
  "turn-start": ["restore"],
  checkout: ["startup"],
  startup: ["checkout"],
};

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  EXCLUDED_KINDS[a.kind].includes(b.kind) &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (path: Path.Path, reservation: Reservation): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return Deferred.await(reservationReleased).pipe(Effect.andThen(reserve(path, reservation)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return reserve(path, reservation).pipe(
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

/**
 * Held while a branch switch checks for running threads and moves the checkout, so no turn starts
 * in between. Take it inside the checkout's lease.
 */
export const withCheckoutReservation = withReservation("checkout");

/**
 * Waits out branch switches in any of `folders`; startups never wait on each other. Take it inside
 * the thread's own lease: a switch holds that lease while it waits for startups.
 */
export const withStartupReservation = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  folders: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  folders.reduceRight(
    (next, folder) => withReservation("startup")(fileSystem, path, folder, next),
    effect,
  );
