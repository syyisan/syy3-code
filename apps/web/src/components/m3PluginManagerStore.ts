import { create } from "zustand";

export const API_BASE = "/api/m3-plugins";

export type M3PluginSlot = "sidebar-tab" | "right-panel" | "thread-toolbar" | "modal";

interface M3PluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly runtime: { readonly type: "static" | "sidecar" };
  readonly slots: ReadonlyArray<M3PluginSlot>;
  readonly subscriptions: ReadonlyArray<string>;
}

export interface M3PluginRecord {
  readonly manifest: M3PluginManifest;
  readonly enabled: boolean;
  readonly status: "active" | "disabled" | "starting" | "error";
  readonly entryUrl: string | null;
  readonly sidecarPort: number | null;
  readonly errorMessage?: string;
}

interface PluginListResponse {
  readonly pluginsDir: string;
  readonly plugins: ReadonlyArray<M3PluginRecord>;
}

interface PluginManagerState {
  readonly plugins: ReadonlyArray<M3PluginRecord>;
  readonly pluginsDir: string;
  readonly managerOpen: boolean;
  /** The manager renders in M3PluginSlotHost, which some pages do not mount. */
  readonly hosted: boolean;
}

export const usePluginManagerStore = create<PluginManagerState>()(() => ({
  plugins: [],
  pluginsDir: "~/.syy3code/plugins",
  managerOpen: false,
  hosted: false,
}));

export const isActivePlugin = (plugin: M3PluginRecord) =>
  plugin.enabled && plugin.entryUrl !== null;

/** Whether an enabled plugin adds a place to use it, so its button has something to open. */
export const selectHasUsablePlugin = ({ hosted, plugins }: PluginManagerState) =>
  hosted && plugins.some((plugin) => isActivePlugin(plugin) && plugin.manifest.slots.length > 0);

export async function refreshPlugins() {
  try {
    const response = await fetch(API_BASE, { cache: "no-store" });
    if (!response.ok) return;
    const { plugins, pluginsDir } = (await response.json()) as PluginListResponse;
    usePluginManagerStore.setState({
      plugins: plugins ?? [],
      ...(pluginsDir ? { pluginsDir } : {}),
    });
  } catch {
    // Server may still be booting.
  }
}

export function openPluginManager() {
  usePluginManagerStore.setState({ managerOpen: true });
  void refreshPlugins();
}

export const closePluginManager = () => usePluginManagerStore.setState({ managerOpen: false });
