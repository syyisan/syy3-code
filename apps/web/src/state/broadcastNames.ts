import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import type { ProviderInstanceConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";

import {
  hostNames,
  rememberPrivateNames,
  setBroadcastMask,
  startBroadcastMask,
  urlFullHostNames,
  urlHostNames,
} from "../broadcastMask";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { discoveredSshNames } from "./desktopSshHosts";
import { environmentPresentations } from "./presentation";

/** The user name a path under a home folder carries. */
function homeFolderUser(path: string | undefined): string | null {
  return path?.match(/(?:^\/(?:home|Users)|^[a-z]:[\\/]Users)[\\/]([^\\/]+)/i)?.[1] ?? null;
}

/** The name given to a provider's account. An ACP agent's is the agent's own, from its registry. */
const accountName = (instance: Pick<ProviderInstanceConfig, "driver" | "displayName">) =>
  instance.driver === "acpRegistry" ? null : instance.displayName;

function collectNames(): Array<string | null | undefined> {
  const names: Array<string | null | undefined> = [...discoveredSshNames()];
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  for (const { entry, serverConfig } of presentations.values()) {
    for (const route of connectionRoutes(entry)) {
      names.push(route.target.label, ...urlHostNames(routeHttpBaseUrl(route)));
      const profile = Option.getOrNull(route.profile);
      if (profile?._tag === "SshConnectionProfile") {
        const { alias, hostname, username } = profile.target;
        names.push(...hostNames(alias), ...hostNames(hostname), username);
      }
    }
    if (serverConfig === null) continue;
    names.push(
      serverConfig.environment.label,
      ...hostNames(serverConfig.hostname),
      homeFolderUser(serverConfig.cwd),
      homeFolderUser(serverConfig.keybindingsConfigPath),
      ...(serverConfig.directEndpoints ?? []).flatMap((endpoint) =>
        urlHostNames(endpoint.httpBaseUrl),
      ),
      ...(serverConfig.remoteOpenTargets ?? []).flatMap((target) => [
        ...hostNames(target.host),
        target.username,
      ]),
      ...Object.values(serverConfig.settings.providerInstances).map(accountName),
      ...(serverConfig.usageLimitSources ?? []).flatMap((source) => [
        source.label,
        ...urlFullHostNames(source.origin),
        ...source.accounts.map((account) => account.workspaceId),
        ...(source.quotaAccounts ?? []).map((account) => account.label),
      ]),
    );
  }
  for (const providers of appAtomRegistry
    .get(environmentPresentations.providersByEnvironmentAtom)
    .values()) {
    for (const provider of providers) {
      const { auth } = provider;
      names.push(
        accountName(provider),
        auth.email,
        auth.workspaceId,
        ...urlFullHostNames(auth.endpoint),
      );
    }
  }
  return names;
}

/**
 * Hides private text from the first paint, before the saved setting is known, and keeps the names
 * to hide in step with the connected machines while the mode is on. Machines are not read before
 * the setting is: pages such as guest links must not open a connection.
 */
export function startBroadcastNames(): void {
  let stopWatching: (() => void) | null = null;
  const watch = () => {
    if (stopWatching !== null) return;
    const remember = () => rememberPrivateNames(collectNames());
    const stops = [
      appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, remember),
      appAtomRegistry.subscribe(environmentPresentations.providersByEnvironmentAtom, remember),
    ];
    remember();
    stopWatching = () => {
      for (const stop of stops) stop();
      stopWatching = null;
    };
  };
  const apply = () => {
    if (!isClientSettingsHydrated()) return;
    const { broadcastMode } = getClientSettings();
    setBroadcastMask(broadcastMode);
    if (broadcastMode) watch();
    else stopWatching?.();
  };
  startBroadcastMask();
  subscribeClientSettings(apply);
  subscribeClientSettingsHydration(apply);
  apply();
}
