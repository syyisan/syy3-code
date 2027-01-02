import { EnvironmentId, type DesktopDiscoveredSshHost } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  ConnectionTransientError,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionSecurityBadge,
  connectionStatusText,
  connectionStatusTitle,
  environmentMcpUrl,
  presentConnectionState,
  unsavedSshHosts,
} from "./presentation.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
  ),
  enabled: true,
};

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
    ...overrides,
  };
}

describe("connection presentation", () => {
  it.each([
    ["http://127.0.0.1:3773", "http://127.0.0.1:3773/mcp"],
    ["https://environment.example.test", "https://environment.example.test/mcp"],
    ["http://192.168.4.53:3773", null],
  ])("offers a sign-in MCP URL from %s only when the agent can use it", (httpBaseUrl, expected) => {
    const target = new PrimaryConnectionTarget({
      environmentId: TARGET.environmentId,
      label: "This machine",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    });
    expect(
      environmentMcpUrl({
        entry: { target, profile: Option.none(), enabled: true },
        requireAgentSignIn: true,
      }),
    ).toBe(expected);
  });

  it("copies the Remote Connect MCP address first, then the route this device is connected over", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => {
      const target = new BearerConnectionTarget({ ...TARGET, connectionId });
      return {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
      };
    };
    const lan = route("lan", "http://192.168.4.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const serve = route("serve", "https://machine.tailnet.ts.net/");
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, serve],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: tailnet.target })).toBe(
      "http://100.115.1.44:3773/mcp",
    );
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.4.53:3773/mcp");
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: lan.target,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  // regression: #16909 Copy MCP URL falls back to an alternate route when the relay route has no address
  it("passes over routes without an address of their own", () => {
    const relay = new RelayConnectionTarget({
      environmentId: TARGET.environmentId,
      label: TARGET.label,
    });
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: relay,
      profile: Option.none(),
      alternateRoutes: [{ target: ENTRY.target, profile: ENTRY.profile }],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: relay })).toBe(
      "https://environment.example.test/mcp",
    );
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: relay,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
    const awaitingApproval = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 1,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          traceId: "trace-2",
        }),
      }),
    );
    expect(awaitingApproval).toEqual({
      phase: "reconnecting",
      error: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      traceId: "trace-2",
      awaitingApproval: true,
    });
    expect(connectionStatusText(awaitingApproval)).toBe(
      "Approve this device on Mac mini. It shows code K7QM-2XFD.",
    );
    expect(connectionStatusTitle(awaitingApproval)).toBe("Waiting for approval");
  });

  it("preserves an explicitly available environment while offline", () => {
    expect(
      presentConnectionState(
        supervisorState({
          desired: false,
          network: "offline",
          phase: "available",
          stage: null,
          attempt: 0,
        }),
      ),
    ).toEqual({
      phase: "available",
      error: null,
      traceId: null,
    });
  });
});

describe("connectionSecurityBadge", () => {
  const entryFor = (httpBaseUrl: string, serverIdentityKey?: string): ConnectionCatalogEntry => ({
    ...ENTRY,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: TARGET.connectionId,
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
        ...(serverIdentityKey ? { serverIdentityKey } : {}),
      }),
    ),
  });

  it("marks loopback origins as local", () => {
    expect(
      connectionSecurityBadge({ entry: entryFor("http://127.0.0.1:3773"), connectedTarget: null }),
    ).toEqual({
      kind: "local",
    });
    expect(
      connectionSecurityBadge({ entry: entryFor("http://localhost:3773"), connectedTarget: null }),
    ).toEqual({
      kind: "local",
    });
  });

  it.each([
    [undefined, "unencrypted"],
    ["pinned-key", "e2ee-app"],
  ])("marks the page's own server with key %s as %s", (serverIdentityKey, kind) => {
    const target = new PrimaryConnectionTarget({
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.20:3773",
      wsBaseUrl: "ws://192.168.1.20:3773",
      ...(serverIdentityKey === undefined ? {} : { serverIdentityKey }),
    });
    const entry = { target, profile: Option.none(), enabled: true };
    expect(connectionSecurityBadge({ entry, connectedTarget: target })).toEqual({ kind });
  });

  it("marks tailnet origins as end-to-end-encrypted transports", () => {
    expect(
      connectionSecurityBadge({
        entry: entryFor("http://100.72.10.4:3773"),
        connectedTarget: null,
      }),
    ).toEqual({ kind: "e2ee-transport" });
    expect(
      connectionSecurityBadge({
        entry: entryFor("https://host.tail-scale.ts.net"),
        connectedTarget: null,
      }),
    ).toEqual({ kind: "e2ee-transport" });
  });

  it("marks plain LAN origins as unencrypted and https ones as TLS only", () => {
    expect(
      connectionSecurityBadge({
        entry: entryFor("http://192.168.1.20:3773"),
        connectedTarget: null,
      }),
    ).toEqual({
      kind: "unencrypted",
    });
    expect(
      connectionSecurityBadge({
        entry: entryFor("https://192.168.1.20:3773"),
        connectedTarget: null,
      }),
    ).toEqual({
      kind: "tls-tunnel",
    });
  });

  // The desktop app reaches the servers it starts inside WSL at the WSL network's own address.
  it.each([
    ["a WSL server beside the primary one", "local:wsl:default", undefined, "local"],
    ["a WSL primary server", null, true, "local"],
    ["a saved machine at the same address", "bearer:172.28.1.2", undefined, "unencrypted"],
    ["a page's server the desktop app did not start", null, undefined, "unencrypted"],
  ])("marks %s correctly", (_, connectionId, startedByDesktopApp, kind) => {
    const route = {
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://172.28.1.2:3773",
      wsBaseUrl: "ws://172.28.1.2:3773",
    };
    const target =
      connectionId === null
        ? new PrimaryConnectionTarget({
            ...route,
            ...(startedByDesktopApp && { startedByDesktopApp }),
          })
        : new BearerConnectionTarget({ ...route, connectionId });
    const profile =
      connectionId === null
        ? Option.none()
        : Option.some(new BearerConnectionProfile({ ...route, connectionId }));
    const entry: ConnectionCatalogEntry = { target, profile, enabled: true };
    expect(connectionSecurityBadge({ entry, connectedTarget: target })).toEqual({ kind });
  });

  it("marks relay routes as TLS terminated at the tunnel", () => {
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: new RelayConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
      }),
      profile: Option.none(),
    };
    expect(connectionSecurityBadge({ entry, connectedTarget: null })).toEqual({
      kind: "tls-tunnel",
    });
  });

  it("the pinned app layer wins over the transport badge", () => {
    expect(
      connectionSecurityBadge({
        entry: entryFor("http://192.168.1.20:3773", "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHw"),
        connectedTarget: null,
      }),
    ).toEqual({ kind: "e2ee-app" });
  });
});

describe("unsavedSshHosts", () => {
  const base = { alias: "box", hostname: "box", username: null };
  const known = (port: number, configuredPort?: number): DesktopDiscoveredSshHost => ({
    ...base,
    port,
    ...(configuredPort === undefined ? {} : { configuredPort }),
    source: "known-hosts",
  });
  const config = (configuredPort?: number): DesktopDiscoveredSshHost => ({
    ...base,
    hostname: "box.example",
    port: null,
    ...(configuredPort === undefined ? {} : { configuredPort }),
    source: "ssh-config",
  });
  const saved = (port: number | null) => ({
    ...base,
    hostname: "box.example",
    username: "dev",
    port,
  });

  it.each([
    ["a known_hosts sibling", [known(2222), known(2223)], 2222, [known(2223)]],
    ["a sibling of the config port", [config(2222), known(2223)], 2222, [known(2223)]],
    [
      "the config host when its sibling is saved",
      [config(2222), known(2223)],
      2223,
      [config(2222)],
    ],
    [
      "only the sibling when the config port is unknown",
      [config(), known(2223)],
      2222,
      [known(2223)],
    ],
    [
      "only the sibling of a host saved without a port",
      [known(2222, 2222), known(2223, 2222)],
      null,
      [known(2223, 2222)],
    ],
    ["nothing for a portless save when the config port is unknown", [known(2222)], null, []],
  ] as const)("keeps %s", (_name, hosts, port, expected) => {
    expect(unsavedSshHosts(hosts, [saved(port)])).toEqual(expected);
  });
});
