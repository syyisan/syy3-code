import {
  createPluginEnvironmentAtoms,
  type EnvironmentPluginView,
} from "@t3tools/client-runtime/state/plugins";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";

import { usePluginManagerStore } from "../components/m3PluginManagerStore";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  useConnectedEnvironmentIds,
  useEnvironmentSaved,
  usePrimaryEnvironmentId,
} from "./environments";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentSessionState } from "./session";

export const pluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);

/** The environment whose plugins this client shows: the one chosen, or this app's own server. */
export function usePluginEnvironmentId(): EnvironmentId | null {
  const chosen = usePluginManagerStore((state) => state.environmentId);
  const chosenSaved = useEnvironmentSaved(chosen);
  const primary = usePrimaryEnvironmentId();
  const [firstConnected] = useConnectedEnvironmentIds();
  return (chosenSaved ? chosen : null) ?? primary ?? firstConnected ?? null;
}

export function useEnvironmentPlugins(environmentId: EnvironmentId | null) {
  // The session's last answer outlives a reconnect, so an open plugin does not close with it.
  const { data: session } = useEnvironmentSessionState(environmentId);
  const canMaintain = session !== null && sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const query = useEnvironmentQuery(
    environmentId === null || !canMaintain
      ? null
      : pluginEnvironment.list({ environmentId, input: null }),
  );
  return { ...query, isDenied: session !== null && !canMaintain };
}

export const isActivePlugin = (plugin: EnvironmentPluginView) =>
  plugin.enabled && plugin.frameUrl !== null;

/** Whether an enabled plugin adds a place to use it, so its button has something to open. */
export function useHasUsablePlugin(): boolean {
  const hosted = usePluginManagerStore((state) => state.hosted);
  const { data } = useEnvironmentPlugins(usePluginEnvironmentId());
  return (
    hosted &&
    data !== null &&
    data.plugins.some((plugin) => isActivePlugin(plugin) && plugin.manifest.slots.length > 0)
  );
}
