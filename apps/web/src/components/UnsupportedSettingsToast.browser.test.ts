import type { ServerConfig } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  configs: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyMap<string, unknown>
  >,
  addToast: vi.fn<(toast: { description?: unknown; onClose?: () => void }) => void>(),
}));

vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.configs = Atom.make<ReadonlyMap<string, unknown>>(new Map());
  return { environmentServerConfigsAtom: mocks.configs } as never;
});
vi.mock(import("../state/presentation"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentSummaries: { identitiesAtom: Atom.make([]) } } as never;
});
vi.mock(import("./ui/toast"), () => ({ toastManager: { add: mocks.addToast } }) as never);

import { appAtomRegistry } from "../rpc/atomRegistry";
import { startUnsupportedSettingsToasts } from "./UnsupportedSettingsToast";

const configWith = (...paths: ReadonlyArray<string>) =>
  new Map([
    [
      "environment",
      {
        environment: { label: "Desk" },
        unsupportedSettings: paths.map((path) => ({ path, settings: ["environmentName"] })),
      } as unknown as ServerConfig,
    ],
  ]);

it("shows each copy until the user closes its toast, across reloads", () => {
  const start = (...paths: ReadonlyArray<string>) => {
    mocks.addToast.mockClear();
    appAtomRegistry.set(mocks.configs, configWith(...paths));
    const stop = startUnsupportedSettingsToasts();
    // A reconnect sends the same snapshot again.
    appAtomRegistry.set(mocks.configs, configWith(...paths));
    stop();
    return mocks.addToast.mock.calls.map(([toast]) => toast);
  };

  const [toast, ...others] = start("/data/first.json");
  expect(others).toEqual([]);
  expect(toast?.description).toContain("environmentName");
  expect(toast?.description).toContain("/data/first.json");
  expect(start("/data/first.json")).toHaveLength(1);

  toast?.onClose?.();
  expect(start("/data/first.json")).toEqual([]);
  expect(start("/data/first.json", "/data/second.json")).toHaveLength(1);
});
