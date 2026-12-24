import "~/index.css";

import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../test/render";
import { M3PluginSlotHost } from "./M3PluginSlotHost";
import { openPluginManager, usePluginManagerStore } from "./m3PluginManagerStore";
import { SidebarChromeFooter } from "./sidebar/SidebarChrome";
import { SidebarProvider } from "./ui/sidebar";

const plugin = (enabled: boolean, slots: ReadonlyArray<string>) => ({
  manifest: {
    id: "sample",
    name: "Sample",
    version: "1.0.0",
    runtime: { type: "static" },
    slots,
    subscriptions: [],
  },
  enabled,
  status: enabled ? "active" : "disabled",
  entryUrl: enabled ? "about:blank" : null,
  sidecarPort: null,
});

const stubPlugins = (plugins: ReadonlyArray<unknown>) =>
  stubGlobal("fetch", async () => Response.json({ pluginsDir: "/plugins", plugins }));

const app = (
  <SidebarProvider>
    <SidebarChromeFooter isElectron={false} />
    <M3PluginSlotHost />
  </SidebarProvider>
);
const button = page.getByRole("button", { name: "Plugins" });
const heading = page.getByRole("heading", { name: "Plugins" });

it.each([
  { reason: "none is installed", plugins: [] },
  { reason: "the only one is off", plugins: [plugin(false, ["modal"])] },
  { reason: "none adds a place to use it", plugins: [plugin(true, [])] },
])("shows no plugins button when $reason, and still opens the manager", async ({ plugins }) => {
  using _fetch = stubPlugins(plugins);
  await using _screen = await render(app);
  await expect.poll(() => usePluginManagerStore.getState().pluginsDir).toBe("/plugins");
  await expect.element(button).not.toBeInTheDocument();

  openPluginManager();
  await expect.element(heading).toBeVisible();
});

it("opens the manager from the sidebar once a plugin can be used", async () => {
  using _fetch = stubPlugins([plugin(true, ["right-panel"])]);
  await using _screen = await render(app);
  await button.click();
  await expect.element(heading).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Panel" })).toBeVisible();
});
