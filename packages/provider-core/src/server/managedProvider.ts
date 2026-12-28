import {
  DEFAULT_AGENT_USAGE_REFRESH_MINUTES,
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  readonly checked: boolean;
  // False while an explicit refresh holds publication for its one-shot enrichment.
  readonly published: boolean;
}

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  if (snapshot.usageLimits === usageLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return usageLimits ? { ...rest, usageLimits } : rest;
}

// A probe cannot know the latest version, so until enrichment looks it up again, keep the last
// answer for the same installed version. Otherwise known updates blink out on every recheck.
function keepKnownLatestVersion(previous: ServerProvider, probed: ServerProvider): ServerProvider {
  const known = previous.versionAdvisory;
  const currentVersion =
    probed.installedVersion !== undefined ? probed.installedVersion : probed.version;
  return probed.enabled &&
    probed.installed &&
    known?.latestVersion &&
    !probed.versionAdvisory?.latestVersion &&
    known.currentVersion === currentVersion
    ? { ...probed, versionAdvisory: known }
    : probed;
}

const FAILED_CHECK_RECHECK_DELAY = "30 seconds";
// Bounds `provider.refresh` so a stalled or long-lived enrichment cannot wedge callers indefinitely.
const ENRICHMENT_REFRESH_TIMEOUT = Duration.seconds(25);

const USAGE_STALE_AFTER_MS = Duration.toMillis("10 minutes");
const USAGE_POLL_MAX_BACKOFF_MS = Duration.toMillis("2 hours");
const USAGE_POLL_MAX_RETRY_AFTER_MS = Duration.toMillis("1 day");
const NO_USAGE_POLL_DELAY = { failures: 0, nextAtMs: 0, retryAfterAtMs: 0 };
const ADVISORY_REFRESH_MS = Duration.toMillis("6 hours");
const ADVISORY_RETRY_MS = Duration.toMillis("1 hour");

/** A failed `pollUsage`. It keeps the published limits and delays the next poll. */
export class UsagePollError extends Schema.TaggedError<UsagePollError>()("UsagePollError", {
  /** How long the service asked callers to wait. */
  retryAfterMs: Schema.optional(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read provider usage limits.";
  }
}

/** A lookup that found no version is often offline; it must not withdraw a known update. */
function keepKnownVersionAdvisory(previous: ServerProvider, next: ServerProvider): ServerProvider {
  const known = previous.versionAdvisory;
  return known?.latestVersion != null &&
    next.versionAdvisory?.latestVersion == null &&
    next.versionAdvisory?.currentVersion === known.currentVersion
    ? { ...next, versionAdvisory: known }
    : next;
}

/**
 * True inside a `checkProvider` whose failure over a ready provider is discarded for a recheck.
 * A provider that also records check results in its own state must leave that failure out of it.
 */
export const DeferringFailedCheck = Context.Reference<boolean>("t3/provider/DeferringFailedCheck", {
  defaultValue: () => false,
});

/**
 * True around a check nobody asked for: a timer, a file change, or the server's own work. Such a
 * check reads no usage limits while periodic usage reads are off.
 */
export const AutomaticCheck = Context.Reference<boolean>("t3/provider/AutomaticCheck", {
  defaultValue: () => false,
});

/**
 * True inside a `checkProvider` that may not ask the provider for limits. It must leave
 * `usageLimits` undefined unless it knows them without asking.
 */
export const SkipUsageRead = Context.Reference<boolean>("t3/provider/SkipUsageRead", {
  defaultValue: () => false,
});

export type UsageLimitsProbeResult =
  | ServerProvider["usageLimits"]
  | {
      readonly usageLimits: ServerProvider["usageLimits"];
      readonly auth?: {
        readonly email?: string | undefined;
        readonly workspaceId?: string | undefined;
        readonly label?: string | undefined;
      };
    };

function unpackUsageLimitsProbe(result: UsageLimitsProbeResult) {
  if (result !== undefined && "usageLimits" in result) {
    return result;
  }
  return { usageLimits: result, auth: undefined };
}

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError>;
  readonly checkUsageLimits?: Effect.Effect<UsageLimitsProbeResult>;
  readonly usageLimitsFromNotifications?: boolean;
  /** While usage reads probeFailed, the interval reruns only `checkUsageLimits`, not the full check. */
  readonly recoverUsageOnInterval?: boolean;
  readonly refreshUsageOnInterval?: Effect.Effect<UsageLimitsProbeResult>;
  /**
   * Reads usage without starting the provider's CLI or changing its login. Undefined means the
   * account cannot be read this way. Runs only while periodic usage reads are on, for limits
   * older than 10 minutes, and backs off after failures: on the interval when no full check is
   * due, and while turns run.
   */
  readonly pollUsage?: (
    snapshot: ServerProvider,
  ) => Effect.Effect<UsageLimitsProbeResult, UsagePollError>;
  /** Identifies the installed CLI without starting it; a change makes the interval check fully. */
  readonly installFingerprint?: Effect.Effect<string | undefined>;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
    /** The install has not changed since the last check, so its resolved maintenance still holds. */
    readonly reuseMaintenance: boolean;
    /**
     * Releases explicit `refresh` callers waiting for this enrichment pass without exiting the
     * fiber. Use when `enrichSnapshot` also keeps a long-lived stream open after initial work.
     */
    readonly signalEnriched: Effect.Effect<void>;
  }) => Effect.Effect<void>;
  /**
   * Set true when `enrichSnapshot` performs bounded one-shot work (such as version-advisory
   * lookup) that explicit `refresh` callers should wait for before publishing.
   */
  readonly awaitEnrichmentOnRefresh?: boolean;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  /** Counts the first interval from the end of the startup check instead of from creation. */
  readonly delayFirstInterval?: boolean;
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
  /** A published check this accepts is retried after 30 seconds instead of the full interval. */
  readonly retryCheckSoon?: (snapshot: ServerProvider) => boolean;
}): Effect.fn.Return<
  ManagedServerProvider,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const initialSettings = yield* input.getSettings;
  const initialSnapshot = yield* input.initialSnapshot(initialSettings);
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot,
    enrichmentGeneration: 0,
    usageAuthLabel: undefined,
    checked: false,
    published: true,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  const firstCheck = yield* Deferred.make<void>();
  const usagePollRef = yield* Ref.make(NO_USAGE_POLL_DELAY);
  const usageAttemptedAtMsRef = yield* Ref.make(0);
  const readerRefreshRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);
  const enrichedAtMsRef = yield* Ref.make(0);
  const checkedInstallRef = yield* Ref.make<string | undefined>(undefined);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const enrichmentBarrierRef = yield* Ref.make<{
    readonly generation: number;
    readonly done: Deferred.Deferred<void>;
  } | null>(null);
  const scope = yield* Effect.scope;
  const awaitEnrichmentOnRefresh =
    input.enrichSnapshot !== undefined && input.awaitEnrichmentOnRefresh === true;

  const publishPendingSnapshot = (generation: number) =>
    Ref.modify(snapshotStateRef, (state) =>
      state.enrichmentGeneration === generation && !state.published
        ? ([state.snapshot, { ...state, published: true }] as const)
        : ([null, state] as const),
    ).pipe(
      Effect.flatMap((snapshot) =>
        snapshot === null ? Effect.void : PubSub.publish(changesPubSub, snapshot),
      ),
    );

  const recordUsageAttempt = Effect.fnUntraced(function* (atMs: number) {
    const now = yield* Clock.currentTimeMillis;
    // An attempt later than now was recorded before the clock went back.
    yield* Ref.update(usageAttemptedAtMsRef, (previous) =>
      previous > now ? atMs : Math.max(previous, atMs),
    );
  });
  const readsUsagePeriodically = host.settings.get.pipe(
    Effect.map((settings) => settings.refreshUsagePeriodically),
    Effect.orElseSucceed(() => false),
  );

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates newer than its input snapshot.
      const merged = withUsageLimits(
        state.usageAuthLabel === undefined
          ? nextSnapshot
          : {
              ...nextSnapshot,
              auth: { ...nextSnapshot.auth, label: state.usageAuthLabel ?? undefined },
            },
        state.snapshot.usageLimits,
      );
      if (state.published && Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged, published: true }] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
  });

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
    periodic = false,
  ) {
    const barrier =
      input.enrichSnapshot && snapshot.enabled
        ? { generation, done: yield* Deferred.make<void>() }
        : null;
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Publish the replacement barrier before interrupting the previous fiber so callers waiting
        // on the old barrier observe the new one instead of a transient null gap. Complete the
        // replaced barrier ourselves too in case the previous fiber is interrupted before its
        // `onExit` handler ever runs.
        const previousBarrier = yield* Ref.getAndSet(enrichmentBarrierRef, barrier);
        const releasePrevious =
          previousBarrier === null
            ? Effect.void
            : Deferred.succeed(previousBarrier.done, undefined).pipe(Effect.asVoid);
        const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
        if (previousFiber) {
          yield* restore(Fiber.interrupt(previousFiber).pipe(Effect.ignore)).pipe(
            Effect.ensuring(releasePrevious),
          );
        } else {
          yield* releasePrevious;
        }

        if (!input.enrichSnapshot || !snapshot.enabled || barrier === null) {
          return;
        }

        yield* Ref.set(enrichedAtMsRef, yield* Clock.currentTimeMillis);
        const signalEnriched = publishPendingSnapshot(generation).pipe(
          Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
          Effect.asVoid,
        );

        const fiber = yield* Effect.interruptible(
          input.enrichSnapshot({
            settings,
            snapshot,
            getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
            publishSnapshot: (nextSnapshot) =>
              publishEnrichedSnapshot(
                generation,
                periodic ? keepKnownVersionAdvisory(snapshot, nextSnapshot) : nextSnapshot,
              ),
            reuseMaintenance: periodic,
            signalEnriched,
          }),
        ).pipe(
          Effect.onExit((exit) =>
            (Exit.hasInterrupts(exit) ? Effect.void : publishPendingSnapshot(generation)).pipe(
              Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
            ),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope),
        );

        yield* Ref.set(enrichmentFiberRef, fiber);
      }).pipe(
        Effect.onInterrupt(() =>
          publishPendingSnapshot(generation).pipe(
            Effect.ensuring(
              barrier === null
                ? Effect.void
                : Ref.update(enrichmentBarrierRef, (current) =>
                    current === barrier ? null : current,
                  ).pipe(Effect.andThen(Deferred.succeed(barrier.done, undefined)), Effect.asVoid),
            ),
          ),
        ),
      ),
    );
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: {
      readonly forceRefresh?: boolean;
      readonly deferFailure?: boolean;
      readonly deferPublish?: boolean;
    },
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    const settingsChanged =
      options?.forceRefresh === true || input.haveSettingsChanged(previousSettings, nextSettings);
    // Nothing watches credential files, so any settings apply rechecks a failed sign-in.
    const { snapshot: currentSnapshot } = yield* Ref.get(snapshotStateRef);
    const forceRefresh =
      options?.forceRefresh === true ||
      (currentSnapshot.enabled && currentSnapshot.auth.status === "unauthenticated");
    if (!forceRefresh && !settingsChanged) {
      yield* Ref.set(settingsRef, nextSettings);
      return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { snapshot, generation } = yield* Ref.modify(snapshotStateRef, (state) => {
            const nextGeneration = state.enrichmentGeneration + 1;
            return [
              { snapshot: state.snapshot, generation: nextGeneration },
              { ...state, enrichmentGeneration: nextGeneration },
            ] as const;
          });
          yield* Ref.set(settingsRef, nextSettings);
          yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
            Effect.onInterrupt(() => publishPendingSnapshot(generation)),
          );
          return snapshot;
        }),
      );
    }

    const skipUsage =
      (yield* SkipUsageRead) || ((yield* AutomaticCheck) && !(yield* readsUsagePeriodically));
    // A probe without usage must not erase a report published while its I/O was in flight.
    const usageBeforeProbe = (yield* Ref.get(snapshotStateRef)).snapshot.usageLimits;
    // Read before the check, so an update landing during it is still seen as a change.
    const checkedInstall = yield* input.installFingerprint ?? Effect.undefined;
    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
      Effect.provideService(SkipUsageRead, skipUsage),
    );
    // One failed periodic check over a ready provider is often transient; recheck before showing it.
    if (
      options?.deferFailure === true &&
      probedSnapshot.status === "error" &&
      probedSnapshot.auth.status !== "unauthenticated"
    ) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (snapshot.enabled && snapshot.status === "ready") {
        yield* Ref.set(recheckPendingRef, true);
        return snapshot;
      }
    }
    const deferPublish =
      options?.deferPublish === true &&
      input.enrichSnapshot !== undefined &&
      probedSnapshot.enabled;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { snapshot, generation, switchedAccount } = yield* Ref.modify(
          snapshotStateRef,
          (state) => {
            const nextGeneration = input.enrichSnapshot
              ? state.enrichmentGeneration + 1
              : state.enrichmentGeneration;
            // Failed reads retain limits only for the same account and original workspace.
            const previous = state.snapshot.auth;
            const differs = (a: string | undefined, b: string | undefined) =>
              a !== undefined && b !== undefined && a !== b;
            const switchedAccount =
              (input.usageLimitsFromNotifications &&
                probedSnapshot.auth.profileId !== previous.profileId) ||
              differs(probedSnapshot.auth.email?.toLowerCase(), previous.email?.toLowerCase()) ||
              (probedSnapshot.auth.workspaceId !== undefined &&
                probedSnapshot.auth.workspaceId !== previous.workspaceId);
            const keepsUsage =
              skipUsage &&
              probedSnapshot.usageLimits === undefined &&
              !switchedAccount &&
              probedSnapshot.enabled &&
              probedSnapshot.installed &&
              probedSnapshot.auth.status !== "unauthenticated" &&
              !differs(probedSnapshot.auth.type, previous.type);
            const published = state.snapshot.usageLimits;
            const probed = probedSnapshot.usageLimits;
            const sameNotificationProfile =
              input.usageLimitsFromNotifications &&
              previous.profileId !== undefined &&
              probedSnapshot.auth.status === "authenticated";
            const usageLimits = switchedAccount
              ? probed
              : keepsUsage ||
                  (probed === undefined && published !== usageBeforeProbe) ||
                  (sameNotificationProfile && published && !published.unavailable)
                ? published
                : resolveUsageLimitsAfterProbe({ published, probed });
            const workspaceId =
              usageLimits === probedSnapshot.usageLimits
                ? undefined
                : state.snapshot.auth.workspaceId;
            const usageAuthLabel =
              !switchedAccount && usageLimits?.checkedAt === state.snapshot.usageLimits?.checkedAt
                ? state.usageAuthLabel
                : undefined;
            const labeledProbe =
              usageAuthLabel === undefined
                ? probedSnapshot
                : {
                    ...probedSnapshot,
                    auth: { ...probedSnapshot.auth, label: usageAuthLabel ?? undefined },
                  };
            // Naming the account can fail where the usage it belongs to is kept.
            const email = keepsUsage && !probedSnapshot.auth.email ? previous.email : undefined;
            const restoredWorkspaceId = probedSnapshot.auth.workspaceId ? undefined : workspaceId;
            const usageSnapshot = withUsageLimits(
              email || restoredWorkspaceId
                ? {
                    ...labeledProbe,
                    auth: {
                      ...labeledProbe.auth,
                      ...(email ? { email } : {}),
                      ...(restoredWorkspaceId ? { workspaceId: restoredWorkspaceId } : {}),
                    },
                  }
                : labeledProbe,
              usageLimits,
            );
            const next = input.enrichSnapshot
              ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
              : usageSnapshot;
            return [
              { snapshot: next, generation: nextGeneration, switchedAccount },
              {
                snapshot: next,
                enrichmentGeneration: nextGeneration,
                usageAuthLabel,
                checked: true,
                published: !deferPublish,
              },
            ] as const;
          },
        );
        yield* Ref.set(settingsRef, nextSettings);
        yield* Ref.set(checkedInstallRef, checkedInstall);
        // A new object each time: a read in progress compares identity to notice the switch.
        if (switchedAccount) {
          yield* Ref.set(usagePollRef, { ...NO_USAGE_POLL_DELAY });
          yield* Ref.set(usageAttemptedAtMsRef, 0);
        }
        if (probedSnapshot.usageLimits) {
          yield* recordUsageAttempt(Date.parse(probedSnapshot.usageLimits.checkedAt));
        }
        if (input.retryCheckSoon !== undefined) {
          const retry = input.retryCheckSoon(snapshot);
          // Wake the interval loop so its next sleep matches this check, wherever the check ran.
          if ((yield* Ref.getAndSet(recheckPendingRef, retry)) !== retry) {
            yield* Queue.offer(refreshIntervalChanges, undefined);
          }
        }
        if (!deferPublish) {
          yield* PubSub.publish(changesPubSub, snapshot);
        }
        yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
          Effect.onInterrupt(() => publishPendingSnapshot(generation)),
        );
        return snapshot;
      }),
    );
  });
  const applySnapshot = (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly deferPublish?: boolean },
  ) => refreshSemaphore.withPermits(1)(applySnapshotBase(nextSettings, options));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fnUntraced(
    function* (update) {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        if (input.usageLimitsFromNotifications && !state.snapshot.auth.profileId) {
          return [null, state] as const;
        }
        const complete = update.complete && update.windows.length > 0;
        const usageLimits = complete
          ? makeUsageLimits(update)
          : applyUsageLimitsUpdate({
              previous: state.snapshot.usageLimits,
              update,
              checkedAt: update.checkedAt,
              usageLimitsFromNotifications: input.usageLimitsFromNotifications,
            });
        const { auth } = state.snapshot;
        const label = update.windows.length > 0 ? update.authLabel : undefined;
        const relabel =
          (label !== undefined || (complete && state.usageAuthLabel !== undefined)) &&
          label !== auth.label;
        if (usageLimits === state.snapshot.usageLimits && !relabel) {
          return [null, state] as const;
        }
        const snapshot = withUsageLimits(
          relabel ? { ...state.snapshot, auth: { ...auth, label } } : state.snapshot,
          usageLimits,
        );
        return [
          state.published ? snapshot : null,
          {
            ...state,
            snapshot,
            usageAuthLabel: label ?? (complete ? null : state.usageAuthLabel),
          },
        ] as const;
      });
      if (snapshotToPublish !== null) {
        yield* PubSub.publish(changesPubSub, snapshotToPublish);
      }
    },
  );

  const awaitEnrichment = Effect.fn("ManagedServerProvider.awaitEnrichment")(function* () {
    while (true) {
      const barrier = yield* Ref.get(enrichmentBarrierRef);
      if (barrier === null) return;
      const completed = yield* Deferred.await(barrier.done).pipe(
        Effect.timeoutOption(ENRICHMENT_REFRESH_TIMEOUT),
      );
      const current = yield* Ref.get(enrichmentBarrierRef);
      if (Option.isNone(completed)) {
        // Only publish if this exact generation is still active; if a newer refresh already
        // replaced it, wait on the replacement with its own deadline instead of flushing its probe.
        if (current !== barrier) continue;
        yield* publishPendingSnapshot(barrier.generation);
        return;
      }
      if (current === barrier) return;
    }
  });

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    const probed = yield* applySnapshot(nextSettings, {
      forceRefresh: true,
      deferPublish: awaitEnrichmentOnRefresh,
    });
    if (!awaitEnrichmentOnRefresh) {
      return probed;
    }
    yield* awaitEnrichment();
    return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
  });

  const canRefreshUsage = (snapshot: ServerProvider) => {
    if (!snapshot.enabled || input.usageLimitsFromNotifications) return false;
    if (input.checkUsageLimits !== undefined) {
      return snapshot.installed && snapshot.auth.status !== "unauthenticated";
    }
    return (
      snapshot.usageLimits !== undefined &&
      snapshot.usageLimits.unavailable?.reason !== "unsupported"
    );
  };

  const applyUsageLimitsResult = Effect.fn("ManagedServerProvider.publishUsage")(function* (
    before: ServerProvider,
    result: UsageLimitsProbeResult,
    late = false,
  ) {
    const { usageLimits: probed, auth: probedAuth } = unpackUsageLimitsProbe(result);
    if (probed === undefined) return;
    const next = yield* Ref.modify(snapshotStateRef, (state) => {
      if (!state.snapshot.enabled || state.snapshot.auth.status === "unauthenticated") {
        return [null, state] as const;
      }
      const differs = (a: string | undefined, b: string | undefined) =>
        a !== undefined && b !== undefined && a !== b;
      const concurrentSwitch =
        differs(state.snapshot.auth.email?.toLowerCase(), before.auth.email?.toLowerCase()) ||
        differs(state.snapshot.auth.workspaceId, before.auth.workspaceId);
      if (concurrentSwitch) return [null, state] as const;
      // A late result has no caller to order it, so a newer read may already be published.
      const published = state.snapshot.usageLimits;
      if (late && published && probed.checkedAt < published.checkedAt) {
        return [null, state] as const;
      }
      const probedSwitched =
        probedAuth !== undefined &&
        (differs(probedAuth.email?.toLowerCase(), state.snapshot.auth.email?.toLowerCase()) ||
          differs(probedAuth.workspaceId, state.snapshot.auth.workspaceId));
      const usageLimits = probedSwitched
        ? probed
        : resolveUsageLimitsAfterProbe({
            published: state.snapshot.usageLimits,
            probed,
          });
      const baseAuth = state.snapshot.auth;
      let nextAuth = baseAuth;
      if (probedSwitched && probedAuth) {
        const { email: _e, workspaceId: _w, label: _l, ...restAuth } = baseAuth;
        nextAuth = {
          ...restAuth,
          ...(probedAuth.email ? { email: probedAuth.email } : {}),
          ...(probedAuth.workspaceId ? { workspaceId: probedAuth.workspaceId } : {}),
          ...(probedAuth.label ? { label: probedAuth.label } : {}),
        };
      } else if (probedAuth) {
        const email = baseAuth.email ?? probedAuth.email;
        const workspaceId = baseAuth.workspaceId ?? probedAuth.workspaceId;
        const label = probedAuth.label ?? baseAuth.label;
        if (
          email !== baseAuth.email ||
          workspaceId !== baseAuth.workspaceId ||
          label !== baseAuth.label
        ) {
          nextAuth = {
            ...baseAuth,
            ...(email ? { email } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(label ? { label } : {}),
          };
        }
      }
      const snapshot = withUsageLimits(
        nextAuth === baseAuth ? state.snapshot : { ...state.snapshot, auth: nextAuth },
        usageLimits,
      );
      const usageAuthLabel = probedSwitched
        ? undefined
        : (probedAuth?.label ?? state.usageAuthLabel);
      if (Equal.equals(state.snapshot, snapshot) && usageAuthLabel === state.usageAuthLabel) {
        return [null, state] as const;
      }
      // Enrichment still running for the previous account must not republish its auth.
      const enrichmentGeneration = state.enrichmentGeneration + (probedSwitched ? 1 : 0);
      const publish = state.published || probedSwitched;
      return [
        publish ? snapshot : null,
        { ...state, snapshot, usageAuthLabel, enrichmentGeneration, published: publish },
      ] as const;
    });
    if (next !== null) {
      yield* PubSub.publish(changesPubSub, next);
    }
  });

  const applyUsageLimitsProbe = Effect.fn("ManagedServerProvider.applyUsageLimitsProbe")(function* (
    checkUsageLimits: Effect.Effect<UsageLimitsProbeResult>,
  ) {
    const { snapshot: before } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(before)) return;
    const startedAtMs = yield* Clock.currentTimeMillis;
    const result = yield* checkUsageLimits;
    // Undefined is a read that asked nobody, such as an idle server left stopped.
    if (result !== undefined) yield* recordUsageAttempt(startedAtMs);
    yield* applyUsageLimitsResult(before, result);
  });

  const usageRefreshLock = input.checkUsageLimits ? usageRefreshSemaphore : refreshSemaphore;
  /** What a user's refresh runs; needs `usageRefreshLock`. */
  const runUsageRefresh = input.checkUsageLimits
    ? applyUsageLimitsProbe(input.checkUsageLimits)
    : Clock.currentTimeMillis.pipe(
        Effect.flatMap(recordUsageAttempt),
        Effect.andThen(input.invalidateUsageCache ?? Effect.void),
        Effect.andThen(input.getSettings),
        Effect.flatMap((settings) => applySnapshotBase(settings, { forceRefresh: true })),
        Effect.asVoid,
      );

  const refreshUsage = Effect.fn("ManagedServerProvider.refreshUsage")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(snapshot)) return;
    // An agent's read never answers from a cache, so it serves this caller too.
    const readerRefresh = yield* Ref.get(readerRefreshRef);
    if (readerRefresh !== null) return yield* Deferred.await(readerRefresh);
    // An in-flight refresh may have read cached usage, so one refresh waits behind it.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                usageRefreshLock.withPermits(1)(release.pipe(Effect.andThen(runUsageRefresh))),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });

  const isReaderRefreshDue = Effect.gen(function* () {
    const minutes = yield* host.settings.get.pipe(
      Effect.map((settings) => settings.agentUsageRefreshMinutes),
      Effect.orElseSucceed(() => DEFAULT_AGENT_USAGE_REFRESH_MINUTES),
    );
    // Only attempts count: a turn's notification dates all limits anew but may carry one window.
    const lastAtMs = yield* Ref.get(usageAttemptedAtMsRef);
    const now = yield* Clock.currentTimeMillis;
    // The clock went back, so no recorded time says how old the limits are.
    if (now < lastAtMs) {
      yield* Ref.set(usagePollRef, { ...NO_USAGE_POLL_DELAY });
      return true;
    }
    return (
      now - lastAtMs >= Duration.toMillis(Duration.minutes(minutes)) &&
      now >= (yield* Ref.get(usagePollRef)).retryAfterAtMs
    );
  });

  /** An agent asked for the limits. Old ones are read the way a user's refresh reads them. */
  const refreshUsageForReader = Effect.fn("ManagedServerProvider.refreshUsageForReader")(
    function* () {
      if (!canRefreshUsage((yield* Ref.get(snapshotStateRef)).snapshot)) return;
      // Waiting for a read already running lets this caller answer with its result.
      yield* usageRefreshLock.withPermits(1)(
        Effect.gen(function* () {
          if (!(yield* isReaderRefreshDue)) return;
          yield* recordUsageAttempt(yield* Clock.currentTimeMillis);
          const done = yield* Deferred.make<void>();
          yield* Ref.set(readerRefreshRef, done).pipe(
            Effect.andThen(runUsageRefresh),
            Effect.ensuring(
              Ref.set(readerRefreshRef, null).pipe(
                Effect.andThen(Deferred.succeed(done, undefined)),
              ),
            ),
          );
        }),
      );
    },
  );

  const intervalUsageRead = (snapshot: ServerProvider) => {
    if (
      !snapshot.installed ||
      snapshot.status !== "ready" ||
      snapshot.auth.status !== "authenticated"
    )
      return undefined;
    if (
      input.recoverUsageOnInterval &&
      snapshot.usageLimits?.unavailable?.reason === "probeFailed"
    ) {
      return input.checkUsageLimits;
    }
    return snapshot.usageLimits?.windows.length ? input.refreshUsageOnInterval : undefined;
  };

  const isUsagePollDue = Effect.fnUntraced(function* (snapshot: ServerProvider) {
    const { usageLimits } = snapshot;
    if (
      !input.pollUsage ||
      !canRefreshUsage(snapshot) ||
      !snapshot.installed ||
      snapshot.status !== "ready" ||
      snapshot.auth.status !== "authenticated" ||
      !usageLimits ||
      usageLimits.unavailable?.reason === "unsupported"
    ) {
      return false;
    }
    const now = yield* Clock.currentTimeMillis;
    return (
      now >= (yield* Ref.get(usagePollRef)).nextAtMs &&
      now - Date.parse(usageLimits.checkedAt) >= USAGE_STALE_AFTER_MS
    );
  });

  const pollStaleUsage = Effect.fn("ManagedServerProvider.pollStaleUsage")(function* () {
    const { pollUsage } = input;
    if (!pollUsage || !(yield* isUsagePollDue((yield* Ref.get(snapshotStateRef)).snapshot))) return;
    // Joins an agent's read even if it fails, instead of asking again right after it.
    const readerRefresh = yield* Ref.get(readerRefreshRef);
    if (readerRefresh !== null) return yield* Deferred.await(readerRefresh);
    const attemptedAtMs = yield* Ref.get(usageAttemptedAtMsRef);
    yield* usageRefreshSemaphore.withPermits(1)(
      Effect.gen(function* () {
        // A read that failed while this one waited is not repeated either.
        if ((yield* Ref.get(usageAttemptedAtMsRef)) !== attemptedAtMs) return;
        // A read that finished while this one waited leaves nothing to do.
        const { snapshot } = yield* Ref.get(snapshotStateRef);
        if (!(yield* isUsagePollDue(snapshot))) return;
        const delay = yield* Ref.get(usagePollRef);
        const startedAtMs = yield* Clock.currentTimeMillis;
        const polled = yield* pollUsage(snapshot).pipe(Effect.result);
        // An account switch during the read reset the delay; this answer is the old account's.
        if ((yield* Ref.get(usagePollRef)) !== delay) return;
        if (polled._tag === "Failure" || polled.success !== undefined) {
          yield* recordUsageAttempt(startedAtMs);
        }
        const now = yield* Clock.currentTimeMillis;
        if (
          polled._tag === "Success" &&
          unpackUsageLimitsProbe(polled.success).usageLimits?.unavailable?.reason !== "probeFailed"
        ) {
          yield* Ref.set(usagePollRef, {
            ...NO_USAGE_POLL_DELAY,
            nextAtMs: now + USAGE_STALE_AFTER_MS,
          });
          yield* applyUsageLimitsResult(snapshot, polled.success);
          return;
        }
        const retryAfterMs =
          polled._tag === "Failure"
            ? Math.min(polled.failure.retryAfterMs ?? 0, USAGE_POLL_MAX_RETRY_AFTER_MS)
            : 0;
        yield* Ref.update(usagePollRef, ({ failures }) => ({
          failures: failures + 1,
          retryAfterAtMs: now + retryAfterMs,
          nextAtMs:
            now +
            Math.max(
              retryAfterMs,
              Math.min(USAGE_STALE_AFTER_MS * 2 ** failures, USAGE_POLL_MAX_BACKOFF_MS),
            ),
        }));
      }),
    );
  });

  const refreshAdvisoryWhenDue = Effect.fn("ManagedServerProvider.refreshAdvisoryWhenDue")(
    function* () {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (!input.enrichSnapshot || !snapshot.installed) return;
      const age = (yield* Clock.currentTimeMillis) - (yield* Ref.get(enrichedAtMsRef));
      if (age < (snapshot.versionAdvisory?.latestVersion ? ADVISORY_REFRESH_MS : ADVISORY_RETRY_MS))
        return;
      const state = yield* Ref.updateAndGet(snapshotStateRef, (current) => ({
        ...current,
        enrichmentGeneration: current.enrichmentGeneration + 1,
      }));
      yield* restartSnapshotEnrichment(
        yield* Ref.get(settingsRef),
        state.snapshot,
        state.enrichmentGeneration,
        true,
      );
    },
  );

  const hasInstallChanged = Effect.gen(function* () {
    if (!input.installFingerprint) return false;
    const current = yield* input.installFingerprint;
    // An updater can remove the CLI for a moment before it writes the new one.
    return current !== undefined && current !== (yield* Ref.get(checkedInstallRef));
  });

  const needsProviderRefresh = (snapshot: ServerProvider, periodicUsage: boolean) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" ||
      // A check that leaves usage out cannot repair it, so failed usage alone must not ask for one.
      input.refreshOnInterval(periodicUsage ? snapshot : withUsageLimits(snapshot, undefined)));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* (
    deferFailure: boolean,
  ) {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    const periodicUsage = yield* readsUsagePeriodically;
    const checkFully = input.getSettings.pipe(
      Effect.flatMap((settings) =>
        applySnapshotBase(settings, { forceRefresh: true, deferFailure }),
      ),
      Effect.provideService(AutomaticCheck, true),
    );
    if (yield* hasInstallChanged) {
      yield* input.resolveMaintenance({ fresh: true });
      yield* checkFully;
      return;
    }
    const needsRefresh = needsProviderRefresh(snapshot, periodicUsage);
    const usageRead = periodicUsage ? intervalUsageRead(snapshot) : undefined;
    if (usageRead) {
      yield* usageRefreshSemaphore.withPermits(1)(applyUsageLimitsProbe(usageRead));
    } else if (needsRefresh) {
      yield* checkFully;
      return;
    }
    if (needsRefresh) return;
    yield* refreshAdvisoryWhenDue();
    if (periodicUsage && !usageRead) yield* pollStaleUsage();
  });

  const shouldRefreshOnInterval = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    const periodicUsage = yield* readsUsagePeriodically;
    // A disabled instance has nothing to probe; a periodic check would only
    // republish a snapshot that differs in checkedAt.
    if (
      !state.snapshot.enabled ||
      (!(periodicUsage && (intervalUsageRead(state.snapshot) || input.pollUsage)) &&
        !needsProviderRefresh(state.snapshot, periodicUsage) &&
        !input.installFingerprint &&
        !input.enrichSnapshot)
    ) {
      return false;
    }
    const instanceId = state.snapshot.instanceId;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
    ]);
    return genericDemand || instanceDemand;
  });

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  // A failed check must not end this subscription: the next settings change
  // retries, like the periodic and initial checks below.
  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    Effect.asVoid(applySnapshot(nextSettings)).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.provideService(AutomaticCheck, false), Effect.forkScoped);

  yield* Effect.forever(
    Effect.all([getRefreshInterval, Ref.get(recheckPendingRef)]).pipe(
      Effect.flatMap(([configuredInterval, recheckPending]) => {
        const refreshInterval =
          recheckPending && Duration.toMillis(Duration.fromInputUnsafe(configuredInterval)) > 0
            ? FAILED_CHECK_RECHECK_DELAY
            : configuredInterval;
        // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races the interval against a settings-change signal, not a timeout
        return Effect.raceFirst(
          Effect.sleep(
            Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) <= 0
              ? "60 seconds"
              : refreshInterval,
          ).pipe(Effect.as(true)),
          Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((intervalElapsed) =>
            intervalElapsed && Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) > 0
              ? shouldRefreshOnInterval.pipe(
                  Effect.flatMap((shouldRefresh) =>
                    shouldRefresh
                      ? Ref.set(recheckPendingRef, false).pipe(
                          Effect.andThen(
                            refreshSemaphore.withPermits(1)(refreshOnInterval(!recheckPending)),
                          ),
                        )
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        );
      }),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(
    (loop) => (input.delayFirstInterval ? Effect.andThen(Deferred.await(firstCheck), loop) : loop),
    Effect.forkScoped,
  );

  // Probes spawn provider CLIs; starting them during server startup slows the first client load.
  yield* (host.awaitServerReady ?? Effect.void).pipe(
    Effect.andThen(
      // Read under the lock, so a settings check in flight cannot be overwritten with older settings.
      refreshSemaphore.withPermits(1)(
        Ref.get(settingsRef).pipe(
          Effect.flatMap((settings) => applySnapshotBase(settings, { forceRefresh: true })),
        ),
      ),
    ),
    Effect.ignoreCause({ log: true }),
    // An automatic check can build this instance, whose first check still reads its usage.
    Effect.provideService(AutomaticCheck, false),
    Effect.ensuring(Deferred.succeed(firstCheck, undefined)),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    isAwaitingFirstCheck: Ref.get(snapshotStateRef).pipe(Effect.map((state) => !state.checked)),
    refresh: Ref.get(snapshotStateRef).pipe(
      // Resolving can contact the vendor or spawn its CLI, which a disabled instance must not do.
      Effect.flatMap(({ snapshot }) =>
        snapshot.enabled ? input.resolveMaintenance({ fresh: true }) : Effect.void,
      ),
      Effect.andThen(refreshSnapshot),
      Effect.tapError(Effect.logError),
      Effect.orDie,
    ),
    applyUsageLimits,
    refreshUsage: () => refreshUsage(),
    refreshStaleUsage: (trigger) =>
      trigger === "read"
        ? refreshUsageForReader()
        : Effect.all([getRefreshInterval, readsUsagePeriodically]).pipe(
            Effect.flatMap(([interval, periodicUsage]) =>
              periodicUsage && Duration.isPositive(Duration.fromInputUnsafe(interval))
                ? pollStaleUsage()
                : Effect.void,
            ),
          ),
    publishUsageProbe: (result) =>
      Ref.get(snapshotStateRef).pipe(
        Effect.flatMap(({ snapshot }) => applyUsageLimitsResult(snapshot, result, true)),
      ),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
