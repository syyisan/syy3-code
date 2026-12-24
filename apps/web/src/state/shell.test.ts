import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  allEnvironmentShellsBootstrappedAtom,
  allReachableShellsLiveAtom,
  createAllEnvironmentProjectSnapshotsReadyAtom,
  environmentShell,
} from "./shell";
import { environmentCatalog } from "../connection/catalog";
import { expectsPrimaryEnvironment } from "../expectedPrimaryEnvironment";
import { environmentSummaries, environmentUnreachableAtom } from "./presentation";
import { defaultProjectFallbackReadyAtom } from "./projects";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

function shellState(status: EnvironmentShellState["status"]): EnvironmentShellState {
  return {
    ...EMPTY_SHELL_STATE,
    status,
    snapshot:
      status === "empty"
        ? Option.none()
        : Option.some({
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: [],
            archivedThreads: [],
          }),
    error: Option.none(),
  };
}

function catalogState(environmentIds: readonly EnvironmentId[]): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(
      environmentIds.map((environmentId) => [
        environmentId,
        {
          target:
            environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId,
                  label: environmentId,
                  httpBaseUrl: `https://${environmentId}.example.test`,
                  wsBaseUrl: `wss://${environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId,
                  connectionId: environmentId,
                  label: environmentId,
                }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  };
}

function makeHarness(requiresPrimaryEnvironment = true) {
  const catalog = Atom.make<EnvironmentCatalogState>({ isReady: false, entries: new Map() });
  const shells = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState>(shellState("empty")),
  );
  const ready = createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: catalog,
    shellStateValueAtom: shells,
    requiresPrimaryEnvironment,
  });
  const registry = AtomRegistry.make();
  return { catalog, shells, ready, registry };
}

describe("project snapshot readiness", () => {
  it("does not clear a saved scope while the ready catalog is still empty", () => {
    const { catalog, ready, registry } = makeHarness();
    expect(registry.get(ready)).toBe(false);
    registry.set(catalog, catalogState([]));
    expect(registry.get(ready)).toBe(false);
    registry.dispose();
  });

  it("waits for primary discovery even if a persisted remote is already live", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([REMOTE]));
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("allows a hosted client to load projects without a primary environment", () => {
    const { catalog, shells, ready, registry } = makeHarness(false);
    registry.set(catalog, catalogState([REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("waits for live snapshots through offline startup and reconnect", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("synchronizing"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("stops waiting for an environment only when it leaves the catalog", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(false);
    registry.set(catalog, catalogState([LOCAL]));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });
});

it("calls an environment unreachable only once primary discovery can prove it absent", () => {
  const UNKNOWN = EnvironmentId.make("unknown");
  const unreachable = (catalog: EnvironmentCatalogState, environmentId: EnvironmentId) => {
    const registry = AtomRegistry.make({
      initialValues: [[environmentCatalog.catalogValueAtom, catalog]],
    });
    try {
      return registry.get(environmentUnreachableAtom(environmentId));
    } finally {
      registry.dispose();
    }
  };
  vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => true } });
  try {
    expect(unreachable(catalogState([REMOTE]), LOCAL)).toBe(false);
    expect(unreachable(catalogState([LOCAL, REMOTE]), UNKNOWN)).toBe(true);
    expect(unreachable(catalogState([LOCAL, REMOTE]), REMOTE)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("expects a primary environment only on desktops with the local environment enabled", () => {
  const desktop = (enabled: boolean) => {
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => enabled } });
    try {
      return expectsPrimaryEnvironment();
    } finally {
      vi.unstubAllGlobals();
    }
  };
  expect(desktop(true)).toBe(true);
  expect(desktop(false)).toBe(false);
});

it.each([undefined, "", "Server update required"])(
  "settles fallback for an unsupported remembered environment: %s",
  (unsupportedReason) => {
    const catalog = catalogState([LOCAL, REMOTE]);
    const entries = new Map(catalog.entries);
    entries.set(REMOTE, {
      ...entries.get(REMOTE)!,
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
    });
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogValueAtom, { ...catalog, entries }],
        [environmentShell.statusAtom(REMOTE), "empty"],
        [environmentCatalog.stateAtom(REMOTE), AsyncResult.success(AVAILABLE_CONNECTION_STATE)],
      ],
    });
    try {
      expect(registry.get(defaultProjectFallbackReadyAtom("remote:project"))).toBe(
        unsupportedReason !== undefined,
      );
    } finally {
      registry.dispose();
    }
  },
);

describe("all environment shells bootstrapped", () => {
  const connectionState = (
    phase: SupervisorConnectionState["phase"],
  ): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
  });

  function bootstrapped(
    catalog: EnvironmentCatalogState,
    connections: Partial<Record<EnvironmentId, SupervisorConnectionState>> = {},
    live: readonly EnvironmentId[] = [],
  ): boolean {
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogAtom, AsyncResult.success(catalog)],
        ...[...catalog.entries.keys()].flatMap((environmentId) => [
          [
            environmentCatalog.stateAtom(environmentId),
            AsyncResult.success(connections[environmentId] ?? AVAILABLE_CONNECTION_STATE),
          ] as const,
          [
            environmentShell.stateValueAtom(environmentId),
            shellState(live.includes(environmentId) ? "live" : "empty"),
          ] as const,
        ]),
      ],
    });
    try {
      return registry.get(allEnvironmentShellsBootstrappedAtom);
    } finally {
      registry.dispose();
    }
  }

  it("waits for the catalog, primary discovery and each environment's first connection state", () => {
    expect(bootstrapped({ isReady: false, entries: new Map() })).toBe(false);
    expect(bootstrapped(catalogState([REMOTE]), {}, [REMOTE])).toBe(false);
    expect(bootstrapped(catalogState([LOCAL, REMOTE]), {}, [LOCAL])).toBe(false);
    expect(
      bootstrapped(catalogState([LOCAL, REMOTE]), { [REMOTE]: connectionState("connecting") }, [
        LOCAL,
      ]),
    ).toBe(false);
    expect(
      bootstrapped(catalogState([LOCAL, REMOTE]), { [REMOTE]: connectionState("offline") }, [
        LOCAL,
      ]),
    ).toBe(true);
  });

  it("settles with no environments when no primary is expected", () => {
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => false } });
    try {
      expect(bootstrapped(catalogState([]))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("startup beside a machine that is often offline", () => {
  const LAPTOP = REMOTE;

  /** The app with the local machine live and the laptop as given. */
  function start(input: {
    readonly phase: SupervisorConnectionState["phase"];
    readonly shell: EnvironmentShellState;
    readonly leftOut: boolean;
    readonly attempt?: number;
  }) {
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogAtom, AsyncResult.success(catalogState([LOCAL, LAPTOP]))],
        [
          environmentCatalog.stateAtom(LOCAL),
          AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
        ],
        [
          environmentCatalog.stateAtom(LAPTOP),
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            phase: input.phase,
            attempt: input.attempt ?? 1,
          }),
        ],
        [environmentShell.stateValueAtom(LOCAL), shellState("live")],
        [environmentShell.stateValueAtom(LAPTOP), input.shell],
        [environmentSummaries.leftOutEnvironmentIdsAtom, new Set(input.leftOut ? [LAPTOP] : [])],
      ],
    });
    registry.mount(allReachableShellsLiveAtom);
    return {
      read: () => ({
        bootstrapped: registry.get(allEnvironmentShellsBootstrappedAtom),
        settled: registry.get(allReachableShellsLiveAtom),
      }),
      [Symbol.dispose]: () => registry.dispose(),
    };
  }
  const startup = (input: Parameters<typeof start>[0]) => {
    using app = start(input);
    return app.read();
  };

  it.each([
    { phase: "connecting", attempt: 2 },
    { phase: "backoff", attempt: 1 },
  ] as const)("goes on without it while $phase, attempt $attempt", (connection) => {
    for (const shell of [shellState("empty"), shellState("cached"), shellState("synchronizing")]) {
      expect(startup({ ...connection, shell, leftOut: true })).toEqual({
        bootstrapped: true,
        settled: true,
      });
    }
    expect(startup({ ...connection, shell: shellState("empty"), leftOut: false })).toEqual({
      bootstrapped: false,
      settled: false,
    });
  });

  it("shows the first screen at once, but gives one-time work a moment for its first connection", () => {
    vi.useFakeTimers();
    try {
      const connecting = { phase: "connecting", shell: shellState("cached") } as const;
      using app = start({ ...connecting, leftOut: true });
      using reliable = start({ ...connecting, leftOut: false });
      expect(app.read()).toEqual({ bootstrapped: true, settled: false });
      vi.advanceTimersByTime(2_999);
      expect(app.read().settled).toBe(false);
      vi.advanceTimersByTime(1);
      expect(app.read().settled).toBe(true);
      // The moment does not end the wait for a machine that is expected to answer.
      expect(reliable.read().settled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads its cached rows before going on", () => {
    expect(startup({ phase: "backoff", shell: EMPTY_SHELL_STATE, leftOut: true })).toEqual({
      bootstrapped: false,
      settled: false,
    });
  });

  it("waits for its fresh rows once it is back", () => {
    const back = { phase: "connected", leftOut: false } as const;
    expect(startup({ ...back, shell: shellState("synchronizing") }).settled).toBe(false);
    expect(startup({ ...back, shell: shellState("live") }).settled).toBe(true);
  });
});
