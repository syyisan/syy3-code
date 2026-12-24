import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

vi.mock("./presentation", () => ({
  environmentPresentations: {
    // Read lazily: the factory runs before this module's own bindings exist.
    get presentationsAtom() {
      return presentationsAtom;
    },
    get providersByEnvironmentAtom() {
      return providersAtom;
    },
  },
}));

import { broadcastSafeText, isBroadcastMasking } from "../broadcastMask";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
  updateClientSettings,
} from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { startBroadcastNames } from "./broadcastNames";

const readMachines = vi.fn();
const machinesAtom = Atom.make<ReadonlyMap<string, unknown>>(new Map()).pipe(Atom.keepAlive);
const presentationsAtom = Atom.make((get) => {
  readMachines();
  return get(machinesAtom);
});
const providersAtom = Atom.make<ReadonlyMap<string, unknown>>(new Map()).pipe(Atom.keepAlive);

const machine = (label: string, httpBaseUrl: string, cwd: string) => ({
  entry: {
    target: { _tag: "PrimaryConnectionTarget", label, httpBaseUrl },
    profile: Option.none(),
  },
  serverConfig: {
    environment: { label },
    cwd,
    settings: { providerInstances: { work: { driver: "codex", displayName: "Harbor account" } } },
  },
});

it("hides from the first paint and keeps the names it learned until the mode is turned off", async () => {
  __resetClientSettingsPersistenceForTests();
  localStorage.setItem(
    "t3code:client-settings:v1",
    JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: true }),
  );
  localStorage.setItem("t3code:broadcast-names:v1", JSON.stringify(["attic-server"]));
  using _storage = { [Symbol.dispose]: () => localStorage.clear() };

  startBroadcastNames();
  expect(isBroadcastMasking()).toBe(true);
  expect(broadcastSafeText("attic-server is offline")).toBe("••• is offline");

  await ensureClientSettingsHydrated();
  appAtomRegistry.set(
    machinesAtom,
    new Map([["one", machine("Lighthouse", "http://Beacon.example:3773", "/home/marlow/code")]]),
  );
  await vi.waitFor(() =>
    expect(broadcastSafeText("Lighthouse beacon Harbor account marlow")).toBe("••• ••• ••• •••"),
  );
  appAtomRegistry.set(machinesAtom, new Map());
  expect(broadcastSafeText("Lighthouse")).toBe("•••");
  expect(localStorage.getItem("t3code:broadcast-names:v1")).toContain("Lighthouse");

  await updateClientSettings({ broadcastMode: false });
  expect(isBroadcastMasking()).toBe(false);
  expect(broadcastSafeText("Lighthouse")).toBe("Lighthouse");
  expect(localStorage.getItem("t3code:broadcast-names:v1")).toBeNull();

  // Turned on again, it learns the names of the machines connected now.
  appAtomRegistry.set(
    machinesAtom,
    new Map([["one", machine("Observatory", "http://192.0.2.7:3773", "/srv")]]),
  );
  await updateClientSettings({ broadcastMode: true });
  expect(broadcastSafeText("Lighthouse Observatory")).toBe("Lighthouse •••");
});

it("reads no machine while the mode is off, so a guest page opens no connection", async () => {
  __resetClientSettingsPersistenceForTests();
  localStorage.setItem("t3code:client-settings:v1", JSON.stringify(DEFAULT_CLIENT_SETTINGS));
  using _storage = { [Symbol.dispose]: () => localStorage.clear() };
  readMachines.mockClear();

  startBroadcastNames();
  expect(isBroadcastMasking()).toBe(true);
  await ensureClientSettingsHydrated();
  await vi.waitFor(() => expect(isBroadcastMasking()).toBe(false));
  expect(readMachines).not.toHaveBeenCalled();
});
