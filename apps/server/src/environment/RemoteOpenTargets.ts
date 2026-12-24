import {
  type RemoteOpenDiscovery,
  type RemoteOpenTarget,
  type RemoteOpenUnavailableReason,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { readTailscaleSshEnabled, readTailscaleStatus } from "@t3tools/tailscale";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { makeRefreshableStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

const SSH_PORT = 22;
// Host addresses carry no zone, so dialing one leaves through an arbitrary interface.
const IPV6_LINK_LOCAL = /^fe[89ab][0-9a-f]:/i;
const TARGETS_CACHE_TTL = "60 seconds";
/** Any client may ask for a probe, which dials sshd and spawns `tailscale`. */
const REFRESH_COOLDOWN = "3 seconds";
// sshd's default MaxStartups 10:30:100 drops connections past 10 unauthenticated
// ones; Docker hosts list a gateway address per running bridge network.
const SSH_PROBE_BATCH = 4;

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

  const sshdListensOnAny = (addresses: Iterable<string>) =>
    Effect.findFirst(Arr.chunksOf(Arr.fromIterable(addresses), SSH_PROBE_BATCH), (batch) =>
      Effect.forEach(batch, (address) => net.hasListenerOnHost(SSH_PORT, address), {
        concurrency: "unbounded",
      }).pipe(Effect.map((listening) => listening.includes(true))),
    ).pipe(Effect.map(Option.isSome));

  const discover = Effect.gen(function* () {
    const username = yield* HostProcess.Username;
    const isWindows = yield* HostProcess.isWindows;

    const tailscaleStatus = yield* readTailscaleStatus.pipe(
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    // Tailscale reports the node's name even when MagicDNS is off and no peer can resolve it.
    const magicDnsName =
      tailscaleStatus?.running === false || tailscaleStatus?.magicDnsEnabled === false
        ? null
        : (tailscaleStatus?.magicDnsName ?? null);
    // Interfaces only: the hostname can resolve to a stale record that is another machine's address.
    const interfaces = Object.values((yield* HostProcess.NetworkInterfaces)()).flatMap(
      (entries) => entries ?? [],
    );
    const hostAddresses = interfaces.map((entry) => entry.address);
    // Status lists only IPv4; take the tailnet IPv6 address from the interfaces.
    const tailnetAddresses = new Set([
      ...(tailscaleStatus?.tailnetIpv4Addresses ?? []),
      ...hostAddresses.filter(isTailnetHost),
    ]);

    const targets: Array<RemoteOpenTarget> = [];

    // Probe the addresses each peer dials: sshd may be bound (ListenAddress) to
    // loopback, the LAN or the tailnet alone, and Tailscale SSH needs no sshd.
    if (magicDnsName !== null) {
      const sshRoute =
        (yield* sshdListensOnAny(tailnetAddresses)) ||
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
      }
    }

    // Interfaces without a link-layer address are VPN and other tunnels, which no LAN peer
    // reaches. Dialing one can loop inside the VPN client (Zscaler on macOS).
    const tunnelAddresses = new Set(
      interfaces.filter((entry) => entry.mac === "00:00:00:00:00:00").map((entry) => entry.address),
    );
    const lanAddresses = hostAddresses.filter(
      (address) =>
        !isLocalLoopbackHost(address) &&
        !IPV6_LINK_LOCAL.test(address) &&
        !tailnetAddresses.has(address) &&
        !tunnelAddresses.has(address),
    );
    if (yield* sshdListensOnAny(lanAddresses)) {
      const mdnsHostLabel = yield* readMdnsHostLabel;
      if (mdnsHostLabel.length > 0) {
        targets.push({
          kind: "mdns",
          host: `${mdnsHostLabel}.local`,
          ...(username === null ? {} : { username }),
        });
      }
      return { targets, unavailableReasons: [] };
    }
    if (targets.length > 0) return { targets, unavailableReasons: [] };

    const unavailableReasons: Array<RemoteOpenUnavailableReason> = [];
    const isNamelessTailnet = magicDnsName === null && tailscaleStatus?.running === true;
    // Peers reach this sshd already; only the name to dial is missing.
    if (isNamelessTailnet && (yield* sshdListensOnAny(tailnetAddresses))) {
      return { targets, unavailableReasons: ["tailscale-magicdns-off"] };
    }
    unavailableReasons.push("sshd-not-listening");
    if (magicDnsName === null) {
      unavailableReasons.push(
        isNamelessTailnet ? "tailscale-magicdns-off" : "tailscale-not-running",
      );
    }
    if (isWindows) unavailableReasons.push("tailscale-ssh-unsupported-on-windows");
    else if (magicDnsName !== null) unavailableReasons.push("tailscale-ssh-disabled");
    return { targets, unavailableReasons };
  });

  const changes = yield* PubSub.unbounded<RemoteOpenDiscovery>();
  // Published even when nothing changed: a subscriber may hold an older result than the last
  // probe's, and only it can tell. Background refreshes and explicit ones both land here.
  const discoverAndPublish = discover.pipe(
    Effect.tap((discovery) => PubSub.publish(changes, discovery)),
  );

  // Advertised on every client connect; probing sshd and tailscaled is slow
  // on a loaded host, so serve the last result while it refreshes.
  const cached = yield* makeRefreshableStaleWhileRevalidate(
    discoverAndPublish,
    TARGETS_CACHE_TTL,
    REFRESH_COOLDOWN,
  );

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
