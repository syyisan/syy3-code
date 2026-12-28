// @effect-diagnostics nodeBuiltinImport:off -- replace the native OS lookup and sync its ESM bindings.
import * as NodeModule from "node:module";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as RemoteOpenTargets from "./RemoteOpenTargets.ts";

afterEach(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
});

const encoder = new TextEncoder();
const LAN_ADDRESS = "192.168.10.20";
const LINK_LOCAL_ADDRESS = "fe80::1";
// Zscaler Client Connector's tunnel address on macOS.
const VPN_TUNNEL_ADDRESS = "fc00::6440:1";
const STALE_DNS_ADDRESS = "192.168.10.99";

const networkInterface = (address: string, mac: string) => ({
  address,
  mac,
  internal: false,
  netmask: "",
  cidr: null,
  ...(address.includes(":")
    ? { family: "IPv6" as const, scopeid: 0 }
    : { family: "IPv4" as const }),
});

const hostInterfaces =
  (lan: ReadonlyArray<string>, tunnels: ReadonlyArray<string> = []) =>
  () => ({
    lo: ["127.0.0.1", "::1"].map((address) => networkInterface(address, "00:00:00:00:00:00")),
    eth0: lan.map((address) => networkInterface(address, "02:00:00:00:00:01")),
    tun0: tunnels.map((address) => networkInterface(address, "00:00:00:00:00:00")),
  });

const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
}

const layerSpawner = (input: {
  readonly status: CommandResult;
  readonly prefs: CommandResult;
  readonly calls?: Array<ReadonlyArray<unknown>>;
}) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      input.calls?.push(args);
      const result =
        args[0] === "--get" && args[1] === "LocalHostName"
          ? { exitCode: 0, stdout: "studio\n" }
          : args[0] === "debug"
            ? input.prefs
            : input.status;
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(result.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(result.stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

const layerNet = (input: {
  readonly ipv4: boolean;
  readonly ipv6: boolean;
  readonly tailnet?: boolean;
  readonly lan?: boolean;
  readonly dial?: (host: string) => Effect.Effect<boolean>;
}) =>
  Layer.succeed(NetService.NetService, {
    canListenOnHost: () => Effect.succeed(true),
    probeListenOnHost: () => Effect.succeed(true),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    hasListenerOnHost: (_port, host) =>
      input.dial !== undefined
        ? input.dial(host)
        : host === LINK_LOCAL_ADDRESS
          ? Effect.die(new Error("Dialed a link-local address without its zone"))
          : host === VPN_TUNNEL_ADDRESS
            ? Effect.die(new Error("Dialed SSH on a VPN tunnel address"))
            : Effect.succeed(
                (host === "127.0.0.1" && input.ipv4) ||
                  (host === "::1" && input.ipv6) ||
                  (host === LAN_ADDRESS && input.lan === true) ||
                  (host === "100.64.1.2" && input.tailnet === true),
              ),
    reserveLoopbackPort: () => Effect.succeed(40_000),
    findAvailablePort: (preferred) => Effect.succeed(preferred),
  });

const resolveTargets = (input: {
  readonly sshd: Parameters<typeof layerNet>[0];
  readonly tailscale: {
    readonly status: CommandResult;
    readonly prefs: CommandResult;
    readonly calls?: Array<ReadonlyArray<unknown>>;
  };
  readonly hostname: string;
  readonly username?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly tunnelAddresses?: ReadonlyArray<string>;
  readonly extraAddresses?: ReadonlyArray<string>;
}) => resolveDiscovery(input).pipe(Effect.map((discovery) => discovery.targets));

const resolveDiscovery = (input: {
  readonly sshd: Parameters<typeof layerNet>[0];
  readonly tailscale: {
    readonly status: CommandResult;
    readonly prefs: CommandResult;
    readonly calls?: Array<ReadonlyArray<unknown>>;
  };
  readonly hostname: string;
  readonly username?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly tunnelAddresses?: ReadonlyArray<string>;
  readonly extraAddresses?: ReadonlyArray<string>;
}) => {
  const resolve = Effect.flatMap(RemoteOpenTargets.RemoteOpenTargets, (service) =>
    service.resolve(),
  ).pipe(
    Effect.provideService(HostProcess.Hostname, input.hostname),
    Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
    Effect.provideService(
      HostProcess.NetworkInterfaces,
      hostInterfaces(
        [LAN_ADDRESS, LINK_LOCAL_ADDRESS, ...(input.extraAddresses ?? [])],
        input.tunnelAddresses,
      ),
    ),
    // What the hostname resolves to may belong to another machine, so it is never dialed.
    Effect.provideService(HostProcess.Addresses, Effect.succeed(new Set([STALE_DNS_ADDRESS]))),
    Effect.provide(
      RemoteOpenTargets.layer.pipe(
        Layer.provide(Layer.mergeAll(layerNet(input.sshd), ProcessRunner.layer)),
        Layer.provide(layerSpawner(input.tailscale)),
      ),
    ),
  );

  return input.username === undefined
    ? resolve
    : resolve.pipe(Effect.provideService(HostProcess.Username, input.username));
};

const prefsJson = (prefs: { readonly RunSSH: boolean; readonly WantRunning: boolean }) => ({
  exitCode: 0,
  stdout: JSON.stringify(
    { ControlURL: "https://controlplane.tailscale.com", ...prefs },
    null,
    "\t",
  ),
});

const STATUS_UP = { exitCode: 0, stdout: TAILSCALE_STATUS_JSON };
const TAILSCALE_UP = { status: STATUS_UP, prefs: prefsJson({ RunSSH: false, WantRunning: true }) };
const TAILSCALE_SSH = { status: STATUS_UP, prefs: prefsJson({ RunSSH: true, WantRunning: true }) };
const TAILSCALE_NO_MAGIC_DNS = {
  status: {
    exitCode: 0,
    stdout: JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.1.2"] } }),
  },
  prefs: prefsJson({ RunSSH: false, WantRunning: true }),
};
// Tailscale still reports the node's full name when the tailnet has MagicDNS turned off.
const TAILSCALE_MAGIC_DNS_OFF = {
  ...TAILSCALE_UP,
  status: {
    exitCode: 0,
    stdout: JSON.stringify({
      BackendState: "Running",
      CurrentTailnet: { MagicDNSEnabled: false },
      Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
    }),
  },
};
const TAILSCALE_DOWN = { status: { exitCode: 1, stdout: "" }, prefs: { exitCode: 1, stdout: "" } };

const NO_ROUTE = {
  targets: [],
  unavailableReasons: ["sshd-not-listening", "tailscale-not-running"],
};
const ROUTE = {
  targets: [{ kind: "mdns", host: "bb-1.local", username: "t3-user" }],
  unavailableReasons: [],
};

/** One service whose sshd the test starts mid-run, on a host without Tailscale. */
const provideMutableSshd =
  (sshd: { listening: boolean }) =>
  <A, E>(effect: Effect.Effect<A, E, RemoteOpenTargets.RemoteOpenTargets | Scope.Scope>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Hostname, "bb-1"),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Username, "t3-user"),
      Effect.provideService(HostProcess.NetworkInterfaces, hostInterfaces([LAN_ADDRESS])),
      Effect.provide(
        RemoteOpenTargets.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(NetService.NetService, {
                canListenOnHost: () => Effect.succeed(true),
                probeListenOnHost: () => Effect.succeed(true),
                isPortAvailableOnLoopback: () => Effect.succeed(true),
                hasListenerOnHost: (_port, host) =>
                  Effect.sync(() => host === LAN_ADDRESS && sshd.listening),
                reserveLoopbackPort: () => Effect.succeed(40_000),
                findAvailablePort: (preferred) => Effect.succeed(preferred),
              }),
              ProcessRunner.layer,
            ),
          ),
          Layer.provide(layerSpawner(TAILSCALE_DOWN)),
        ),
      ),
    );

describe("RemoteOpenTargets", () => {
  it.effect.each([
    { binding: "LAN address only", ipv4: false, lan: true },
    { binding: "loopback only", ipv4: true, lan: false },
  ])(
    "advertises the Mac's Bonjour name only if sshd accepts LAN connections ($binding)",
    ({ ipv4, lan }) =>
      Effect.gen(function* () {
        const discovery = yield* resolveDiscovery({
          sshd: { ipv4, ipv6: false, lan },
          tailscale: TAILSCALE_DOWN,
          platform: "darwin",
          hostname: "buildbox",
          username: "t3-user",
        });
        expect(discovery).toEqual(
          lan
            ? {
                targets: [{ kind: "mdns", host: "studio.local", username: "t3-user" }],
                unavailableReasons: [],
              }
            : NO_ROUTE,
        );
      }),
  );

  it.effect("advertises nothing when no sshd accepts and Tailscale SSH is off", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
        username: "t3-user",
      });
      expect(targets).toEqual([]);
    }),
  );

  it.effect("advertises only the tailnet name when Tailscale SSH serves without sshd", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: TAILSCALE_SSH,
        hostname: "bb-1",
        username: "t3-user",
      });
      expect(targets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net", username: "t3-user" },
      ]);
    }),
  );

  it.effect("advertises the tailnet name when sshd listens only on the tailnet address", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false, tailnet: true },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
        username: "t3-user",
      });
      expect(targets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net", username: "t3-user" },
      ]);
    }),
  );

  it.effect("ignores a stored RunSSH after `tailscale down`", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: { status: STATUS_UP, prefs: prefsJson({ RunSSH: true, WantRunning: false }) },
        hostname: "bb-1",
        username: null,
      });
      expect(targets).toEqual([]);
    }),
  );

  it.effect("drops the tailnet name after `tailscale down` while sshd listens", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: true, ipv6: false, lan: true },
        tailscale: {
          // After `tailscale down`, status still exits 0 and keeps Self from the last netmap.
          status: {
            exitCode: 0,
            stdout: JSON.stringify({
              BackendState: "Stopped",
              Self: {
                DNSName: "bb-1.tail1234.ts.net.",
                TailscaleIPs: ["100.64.1.2"],
                Online: false,
              },
            }),
          },
          prefs: prefsJson({ RunSSH: false, WantRunning: false }),
        },
        hostname: "bb-1",
        username: "t3-user",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "t3-user" }]);
    }),
  );

  it.effect("does not dial an address only the hostname resolves to", () =>
    Effect.gen(function* () {
      const dialed: Array<string> = [];
      const targets = yield* resolveTargets({
        sshd: {
          ipv4: false,
          ipv6: false,
          dial: (host) =>
            Effect.sync(() => {
              dialed.push(host);
              return host === STALE_DNS_ADDRESS;
            }),
        },
        tailscale: TAILSCALE_DOWN,
        hostname: "bb-1",
      });
      expect(targets).toEqual([]);
      expect(dialed).toEqual([LAN_ADDRESS]);
    }),
  );

  it.effect("does not dial SSH on a VPN tunnel address", () =>
    Effect.gen(function* () {
      const noTailscale = { exitCode: 1, stdout: "" };
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false, lan: true },
        tailscale: { status: noTailscale, prefs: noTailscale },
        hostname: "bb-1",
        username: "t3-user",
        tunnelAddresses: [VPN_TUNNEL_ADDRESS],
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "t3-user" }]);
    }),
  );

  it.effect(
    "dials only a few addresses on a host with many Docker bridges when sshd listens on all",
    () =>
      Effect.gen(function* () {
        // sshd's default MaxStartups 10:30:100 drops connections once 10 are unauthenticated.
        const bridgeGateways = Array.from({ length: 30 }, (_, index) => `172.18.${index}.1`);
        let dials = 0;
        let inFlight = 0;
        let peakInFlight = 0;
        const noTailscale = { exitCode: 1, stdout: "" };
        const targets = yield* resolveTargets({
          sshd: {
            ipv4: true,
            ipv6: true,
            dial: () =>
              Effect.gen(function* () {
                dials += 1;
                inFlight += 1;
                peakInFlight = Math.max(peakInFlight, inFlight);
                yield* Effect.yieldNow;
                inFlight -= 1;
                return true;
              }),
          },
          tailscale: { status: noTailscale, prefs: noTailscale },
          hostname: "bb-1",
          username: "t3-user",
          extraAddresses: bridgeGateways,
        });
        expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local", username: "t3-user" }]);
        expect(peakInFlight).toBeLessThanOrEqual(4);
        expect(dials).toBeLessThanOrEqual(4);
      }),
  );

  it.effect.each([
    {
      name: "no sshd and no Tailscale",
      tailscale: TAILSCALE_DOWN,
      platform: "linux" as const,
      reasons: ["sshd-not-listening", "tailscale-not-running"],
    },
    {
      name: "no sshd and Tailscale SSH off",
      tailscale: TAILSCALE_UP,
      platform: "darwin" as const,
      reasons: ["sshd-not-listening", "tailscale-ssh-disabled"],
    },
    {
      name: "a Windows host on a tailnet, where Tailscale SSH cannot serve",
      tailscale: TAILSCALE_UP,
      platform: "win32" as const,
      reasons: ["sshd-not-listening", "tailscale-ssh-unsupported-on-windows"],
    },
    {
      name: "a Windows host without Tailscale",
      tailscale: TAILSCALE_DOWN,
      platform: "win32" as const,
      reasons: [
        "sshd-not-listening",
        "tailscale-not-running",
        "tailscale-ssh-unsupported-on-windows",
      ],
    },
    {
      name: "Tailscale running without MagicDNS",
      tailscale: TAILSCALE_NO_MAGIC_DNS,
      platform: "linux" as const,
      reasons: ["sshd-not-listening", "tailscale-magicdns-off"],
    },
    {
      name: "MagicDNS turned off for the tailnet",
      tailscale: TAILSCALE_MAGIC_DNS_OFF,
      platform: "linux" as const,
      reasons: ["sshd-not-listening", "tailscale-magicdns-off"],
    },
    {
      name: "sshd on a tailnet address that has no name",
      tailscale: TAILSCALE_MAGIC_DNS_OFF,
      platform: "win32" as const,
      tailnet: true,
      reasons: ["tailscale-magicdns-off"],
    },
    {
      name: "a Windows host with Tailscale running without MagicDNS",
      tailscale: TAILSCALE_NO_MAGIC_DNS,
      platform: "win32" as const,
      reasons: [
        "sshd-not-listening",
        "tailscale-magicdns-off",
        "tailscale-ssh-unsupported-on-windows",
      ],
    },
  ])(
    "says why nothing is advertised with $name",
    ({ tailscale, platform, reasons, tailnet = false }) =>
      Effect.gen(function* () {
        const discovery = yield* resolveDiscovery({
          sshd: { ipv4: false, ipv6: false, tailnet },
          tailscale,
          hostname: "bb-1",
          username: "t3-user",
          platform,
        });
        expect(discovery).toEqual({ targets: [], unavailableReasons: reasons });
      }),
  );

  it.effect("does not ask Tailscale for its SSH setting on a Windows host", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      yield* resolveDiscovery({
        sshd: { ipv4: false, ipv6: false },
        tailscale: { ...TAILSCALE_SSH, calls },
        hostname: "bb-1",
        username: "t3-user",
        platform: "win32",
      });
      expect(calls.some((args) => args[0] === "debug")).toBe(false);
    }),
  );

  it.effect("refresh probes past the cache and publishes the result", () =>
    Effect.gen(function* () {
      const sshd = { listening: false };
      yield* Effect.gen(function* () {
        const service = yield* RemoteOpenTargets.RemoteOpenTargets;
        const changes = yield* service.subscribeChanges;
        expect((yield* service.resolve()).targets).toEqual([]);

        // sshd starts within the cache's TTL: a cached read still says "no route".
        sshd.listening = true;
        expect((yield* service.resolve()).targets).toEqual([]);
        yield* TestClock.adjust("3 seconds");
        expect(yield* service.refresh()).toEqual(ROUTE);
        expect((yield* service.resolve()).targets).toEqual(ROUTE.targets);
        expect(Array.from(yield* changes.pipe(Stream.take(2), Stream.runCollect))).toEqual([
          NO_ROUTE,
          ROUTE,
        ]);
      }).pipe(provideMutableSshd(sshd));
    }),
  );

  it.effect("check again reaches a connection that missed the probe which found the route", () =>
    Effect.gen(function* () {
      const sshd = { listening: false };
      yield* Effect.gen(function* () {
        const service = yield* RemoteOpenTargets.RemoteOpenTargets;
        // The connection reads "no route", and a probe finds the route before it is listening.
        expect(yield* service.resolve()).toEqual(NO_ROUTE);
        sshd.listening = true;
        yield* TestClock.adjust("3 seconds");
        expect(yield* service.refresh()).toEqual(ROUTE);
        const changes = yield* service.subscribeChanges;

        // Its own "check again" finds what the server already knew, and must still be told.
        yield* TestClock.adjust("3 seconds");
        expect(yield* service.refresh()).toEqual(ROUTE);
        expect(Array.from(yield* changes.pipe(Stream.take(1), Stream.runCollect))).toEqual([ROUTE]);
      }).pipe(provideMutableSshd(sshd));
    }),
  );

  it.effect("a subscription taken before a stale read gets the refresh that read started", () =>
    Effect.gen(function* () {
      const sshd = { listening: false };
      yield* Effect.gen(function* () {
        const service = yield* RemoteOpenTargets.RemoteOpenTargets;
        expect(yield* service.resolve()).toEqual(NO_ROUTE);
        yield* TestClock.adjust("61 seconds");
        sshd.listening = true;

        const changes = yield* service.subscribeChanges;
        expect(yield* service.resolve()).toEqual(NO_ROUTE);
        expect(Array.from(yield* changes.pipe(Stream.take(1), Stream.runCollect))).toEqual([ROUTE]);
      }).pipe(provideMutableSshd(sshd));
    }),
  );
});
