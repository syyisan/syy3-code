import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  leftOutEnvironmentIds,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(
  environmentId: EnvironmentId,
  label = environmentId as string,
): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: {}, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("orders pinned environments first and re-emits when pin state changes", () => {
    const h = harness();
    const stopPresentations = h.registry.subscribe(h.full.presentationsAtom, () => {});
    const stopSummaries = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [FIRST, false],
        [SECOND, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), pinned: true }],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.identitiesAtom).map((item) => item.environmentId)).toEqual([
        SECOND,
        FIRST,
      ]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [SECOND, true],
        [FIRST, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, entry(SECOND)],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
    } finally {
      stopPresentations();
      stopSummaries();
      h.registry.dispose();
    }
  });

  it("leaves out unsupported environments", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), unsupportedReason: "Server is too old." }],
        ]),
      });
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("follows refused routes when nothing else about the connection changes", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual([]);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, refusedRouteIds: ["direct"] }),
      );
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual(["direct"]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection presentation", () => {
  it("presents an enabled environment as connecting until its supervisor reports", () => {
    const h = harness();
    const phase = () => h.registry.get(h.full.presentationAtom(FIRST))?.connection.phase;
    const stop = h.registry.subscribe(h.full.presentationAtom(FIRST), () => {});
    try {
      expect(phase()).toBe("connecting");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(phase()).toBe("available");
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(phase()).toBe("available");
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection subscriptions", () => {
  it("does not notify connection readers when only the server config changes", () => {
    const h = harness();
    const atom = h.full.connectionAtom(FIRST);
    let notifications = 0;
    const stop = h.registry.subscribe(atom, () => {
      notifications += 1;
    });
    try {
      const connection = h.registry.get(atom);
      h.registry.set(h.configs(FIRST), config("/elsewhere"));
      expect(h.registry.get(h.full.presentationAtom(FIRST))?.serverConfig?.cwd).toBe("/elsewhere");
      expect(h.registry.get(atom)).toBe(connection);
      expect(notifications).toBe(0);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("machines that are often offline", () => {
  const LAPTOP = FIRST;
  const SERVER = SECOND;
  const connection = (
    phase: SupervisorConnectionState["phase"],
    overrides: Partial<SupervisorConnectionState> = {},
  ): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
    ...overrides,
  });
  const machines = (
    stays: { readonly alwaysOn?: boolean } = { alwaysOn: false },
    laptopIsPrimary = false,
  ) => {
    const states = Atom.family((_id: EnvironmentId) =>
      Atom.make(AsyncResult.success(connection("connecting"))),
    );
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [
          LAPTOP,
          laptopIsPrimary
            ? entry(LAPTOP)
            : {
                ...entry(LAPTOP),
                target: new BearerConnectionTarget({
                  environmentId: LAPTOP,
                  connectionId: LAPTOP,
                  label: LAPTOP,
                }),
              },
        ],
        [SERVER, entry(SERVER)],
      ]),
    });
    const laptopConfig = config();
    const { presentationAtom } = createEnvironmentPresentationAtoms({
      catalogValueAtom: catalog,
      stateAtom: states,
      serverConfigValueAtom: Atom.family((id: EnvironmentId) =>
        Atom.make<ServerConfig | null>(
          id === LAPTOP
            ? { ...laptopConfig, environment: { ...laptopConfig.environment, ...stays } }
            : laptopConfig,
        ),
      ),
    });
    const summaries = createEnvironmentSummaryAtoms({
      catalogValueAtom: catalog,
      presentationAtom,
    });
    const registry = AtomRegistry.make();
    registry.mount(summaries.leftOutEnvironmentIdsAtom);
    return {
      set: (id: EnvironmentId, state: SupervisorConnectionState) =>
        registry.set(states(id), AsyncResult.success(state)),
      leftOut: () => [...registry.get(summaries.leftOutEnvironmentIdsAtom)],
      summaries: () => registry.get(summaries.environmentsAtom),
    };
  };
  const timeout = new ConnectionTransientError({ reason: "timeout", detail: "timed out" });

  it("waits again as soon as the machine answers, and not once it drops", () => {
    const h = machines();
    expect(h.leftOut()).toEqual([LAPTOP]);
    h.set(SERVER, connection("connected"));
    h.set(LAPTOP, connection("backoff", { attempt: 1, lastFailure: timeout }));
    expect(h.leftOut()).toEqual([LAPTOP]);
    h.set(LAPTOP, connection("connecting", { attempt: 2, lastFailure: timeout }));
    expect(h.leftOut()).toEqual([LAPTOP]);
    h.set(LAPTOP, connection("connected"));
    expect(h.leftOut()).toEqual([]);
    h.set(LAPTOP, connection("backoff", { attempt: 1, lastFailure: timeout }));
    expect(h.leftOut()).toEqual([LAPTOP]);
  });

  it("waits for it while no other machine can take its place", () => {
    const h = machines();
    h.set(
      SERVER,
      connection("blocked", {
        lastFailure: new ConnectionBlockedError({ reason: "authentication", detail: "sign in" }),
      }),
    );
    expect(h.leftOut()).toEqual([]);
    h.set(SERVER, connection("offline"));
    expect(h.leftOut()).toEqual([]);
  });

  it("keeps an expected-offline machine when the other one awaits approval", () => {
    const h = machines();
    const pending = connection("backoff", {
      lastFailure: new ConnectionTransientError({
        reason: "approval-pending",
        detail: "waiting",
      }),
    });
    h.set(SERVER, pending);
    expect(h.leftOut()).toEqual([]);
    // Its own pending approval is something the user acts on, so it stays reported.
    h.set(SERVER, connection("connected"));
    h.set(LAPTOP, pending);
    expect(h.leftOut()).toEqual([]);
  });

  it.each([{ alwaysOn: true }, {}])("waits for a machine that reports %j", (stays) => {
    const h = machines(stays);
    h.set(SERVER, connection("connected"));
    expect(h.leftOut()).toEqual([]);
  });

  it("waits for the machine that serves the app, even a laptop", () => {
    const h = machines({ alwaysOn: false }, true);
    h.set(SERVER, connection("connected"));
    expect(h.leftOut()).toEqual([]);
  });

  it("ignores a disabled machine on either side", () => {
    const h = machines();
    h.set(SERVER, connection("connected"));
    const [laptop, server] = h.summaries();
    expect(leftOutEnvironmentIds([laptop!, { ...server!, isEnabled: false }]).size).toBe(0);
    expect(leftOutEnvironmentIds([{ ...laptop!, isEnabled: false }, server!]).size).toBe(0);
  });
});
