import type { ServerConfig } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  configs: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyMap<string, unknown>
  >,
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

import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { ToastProvider } from "./ui/toast";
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

it("shows each copy until the user closes its toast, across reloads", async () => {
  /** What a freshly loaded page shows for these copies. */
  const load = (...paths: ReadonlyArray<string>) => {
    appAtomRegistry.set(mocks.configs, configWith(...paths));
    const stop = startUnsupportedSettingsToasts();
    // A reconnect sends the same snapshot again.
    appAtomRegistry.set(mocks.configs, configWith(...paths));
    stop();
  };
  const toasts = page.getByText("Some settings on Desk are not supported");

  await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
  load("/data/first.json");
  await expect.element(toasts).toBeVisible();
  await expect.element(page.getByText(/environmentName.*\/data\/first\.json/)).toBeVisible();
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await expect.element(toasts).not.toBeInTheDocument();

  load("/data/first.json", "/data/second.json");
  await expect.element(page.getByText(/\/data\/second\.json/)).toBeVisible();
  expect(page.getByText(/\/data\/first\.json/).elements()).toEqual([]);
});
