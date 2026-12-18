import {
  type RemoteOpenDiscovery,
  type RemoteOpenTarget,
  type RemoteOpenUnavailableReason,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { readTailscaleSshEnabled, readTailscaleStatus } from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { makeRefreshableStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

const SSH_PORT = 22;
const TARGETS_CACHE_TTL = "60 seconds";

export class RemoteOpenTargets extends Context.Service<
  RemoteOpenTargets,
  {
    readonly resolve: () => Effect.Effect<RemoteOpenDiscovery>;
    /** Answers from a probe instead of the cache, joining the one in flight if any. */
    readonly refresh: () => Effect.Effect<RemoteOpenDiscovery>;
    /**
     * Every probe's result from the moment of acquiring, changed or not. Acquire before
     * `resolve` so a probe that finishes in between is buffered instead of lost.
     */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<RemoteOpenDiscovery>,
      never,
      Scope.Scope
    >;
  }
>()("t3/environment/RemoteOpenTargets") {}

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const processRunner = yield* ProcessRunner.ProcessRunner;

  // macOS publishes its Bonjour name (System Settings → Local Hostname), which can
  // differ from the Unix hostname; elsewhere mDNS uses the hostname's first label.
  const readMdnsHostLabel = Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "darwin") {
      const localHostName = yield* processRunner
        .run({
          command: "scutil",
          args: ["--get", "LocalHostName"],
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        );
      if (localHostName.length > 0) return localHostName;
    }
    const hostname = yield* HostProcess.Hostname;
    return hostname.split(".")[0]?.trim() ?? "";
  });

  const discover = Effect.gen(function* () {
    // Check both loopback families: sshd can be bound IPv6-only.
    const sshdListening = yield* Effect.zipWith(
      net.hasListenerOnHost(SSH_PORT, "127.0.0.1"),
      net.hasListenerOnHost(SSH_PORT, "::1"),
      (ipv4, ipv6) => ipv4 || ipv6,
    );
    const username = yield* HostProcess.Username;

    const tailscaleStatus = yield* readTailscaleStatus.pipe(
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const magicDnsName =
      tailscaleStatus?.running === false ? null : (tailscaleStatus?.magicDnsName ?? null);

    const targets: Array<RemoteOpenTarget> = [];
    const unavailable = (...reasons: ReadonlyArray<RemoteOpenUnavailableReason>) => ({
      targets,
      unavailableReasons: [
        "sshd-not-listening",
        ...reasons,
      ] satisfies ReadonlyArray<RemoteOpenUnavailableReason>,
    });

    if (!sshdListening) {
      const isWindows = yield* HostProcess.isWindows;
      // sshd may listen only on the tailnet address (ListenAddress), and Tailscale SSH
      // needs no local sshd; tailscaled alone does not prove an SSH route.
      if (magicDnsName === null) {
        // A running tailscaled without MagicDNS is up, just nameless, so say nothing about it.
        return unavailable(
          ...(tailscaleStatus?.running === true ? [] : (["tailscale-not-running"] as const)),
          ...(isWindows ? (["tailscale-ssh-unsupported-on-windows"] as const) : []),
        );
      }
      const tailnetSshdListening = yield* Effect.forEach(
        tailscaleStatus?.tailnetIpv4Addresses ?? [],
        (address) => net.hasListenerOnHost(SSH_PORT, address),
      ).pipe(Effect.map((listening) => listening.includes(true)));
      const sshRoute =
        tailnetSshdListening ||
        (!isWindows &&
          (yield* readTailscaleSshEnabled.pipe(
            Effect.orElseSucceed(() => false),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )));
      if (sshRoute) {
        targets.push({
          kind: "tailscale",
          host: magicDnsName,
          ...(username === null ? {} : { username }),
        });
        return { targets, unavailableReasons: [] };
      }
      return unavailable(
        isWindows ? "tailscale-ssh-unsupported-on-windows" : "tailscale-ssh-disabled",
      );
    }

    if (magicDnsName !== null) {
      targets.push({
        kind: "tailscale",
        host: magicDnsName,
        ...(username === null ? {} : { username }),
      });
    }

    const mdnsHostLabel = yield* readMdnsHostLabel;
    if (mdnsHostLabel.length > 0) {
      targets.push({
        kind: "mdns",
        host: `${mdnsHostLabel}.local`,
        ...(username === null ? {} : { username }),
      });
    }

    return { targets, unavailableReasons: [] };
  });

  const changes = yield* PubSub.unbounded<RemoteOpenDiscovery>();
  // Published even when nothing changed: a subscriber may hold an older result than the last
  // probe's, and only it can tell. Background refreshes and explicit ones both land here.
  const discoverAndPublish = discover.pipe(
    Effect.tap((discovery) => PubSub.publish(changes, discovery)),
  );

  // Advertised on every client connect; probing sshd and tailscaled is slow
  // on a loaded host, so serve the last result while it refreshes.
  const cached = yield* makeRefreshableStaleWhileRevalidate(discoverAndPublish, TARGETS_CACHE_TTL);

  return RemoteOpenTargets.of({
    resolve: Effect.fn("RemoteOpenTargets.resolve")(function () {
      return cached.read;
    }),
    refresh: Effect.fn("RemoteOpenTargets.refresh")(function () {
      return cached.refresh;
    }),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(RemoteOpenTargets, make);
