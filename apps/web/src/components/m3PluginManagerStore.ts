import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

interface PluginManagerState {
  /** The environment chosen in the manager, or null while none was. */
  readonly environmentId: EnvironmentId | null;
  readonly managerOpen: boolean;
  /** The manager renders in M3PluginSlotHost, which some pages do not mount. */
  readonly hosted: boolean;
}

export const usePluginManagerStore = create<PluginManagerState>()(() => ({
  environmentId: null,
  managerOpen: false,
  hosted: false,
}));

export const openPluginManager = () => usePluginManagerStore.setState({ managerOpen: true });

export const closePluginManager = () => usePluginManagerStore.setState({ managerOpen: false });
