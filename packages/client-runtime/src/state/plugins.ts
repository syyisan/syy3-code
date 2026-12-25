import type {
  EnvironmentPlugin,
  EnvironmentPluginInstallRequest,
  EnvironmentPluginToggleRequest,
  EnvironmentPluginUninstallRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

// Listing waits for sidecars that are still starting.
const PLUGIN_REQUEST_TIMEOUT_MS = 20_000;
// An install clones a repository.
const PLUGIN_INSTALL_TIMEOUT_MS = 180_000;

const FRAME_PATH_PREFIX = "/api/m3-plugins/frame/";

export interface EnvironmentPluginView extends Omit<EnvironmentPlugin, "entryUrl"> {
  /** The plugin's page on its environment, or null when it has none this client can show. */
  readonly frameUrl: string | null;
  /** The server is too old to give out page addresses that work without the user's own session. */
  readonly needsServerUpdate: boolean;
}

export interface EnvironmentPluginsView {
  readonly pluginsDir: string;
  readonly plugins: ReadonlyArray<EnvironmentPluginView>;
}

export function resolveEnvironmentPlugin(
  { entryUrl, ...plugin }: EnvironmentPlugin,
  httpBaseUrl: string,
): EnvironmentPluginView {
  const isFramePath = entryUrl?.startsWith(FRAME_PATH_PREFIX) === true;
  return {
    ...plugin,
    frameUrl: isFramePath ? new URL(entryUrl, httpBaseUrl).href : null,
    needsServerUpdate: entryUrl !== null && !isFramePath,
  };
}

export const listEnvironmentPlugins = Effect.fn("clientRuntime.state.listEnvironmentPlugins")(
  function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const listed = yield* executeConnectedEnvironmentHttpRequest({
      group: "plugins",
      method: "GET",
      url: (urls) => urls.list(),
      timeoutMs: PLUGIN_REQUEST_TIMEOUT_MS,
      request: ({ client, headers }) => client.list({ headers }),
    });
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    return {
      pluginsDir: listed.pluginsDir,
      plugins: Option.match(prepared, {
        onNone: () => [],
        onSome: ({ httpBaseUrl }) =>
          listed.plugins.map((plugin) => resolveEnvironmentPlugin(plugin, httpBaseUrl)),
      }),
    } satisfies EnvironmentPluginsView;
  },
);

/** Plugins live on the chosen environment, and are managed with this client's own session there. */
export function createPluginEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    list: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:plugins:list",
      execute: (_input: null) => listEnvironmentPlugins(),
    }),
    install: createEnvironmentCommand(runtime, {
      label: "environment-data:plugins:install",
      execute: (input: EnvironmentPluginInstallRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "plugins",
          method: "POST",
          url: (urls) => urls.install(),
          timeoutMs: PLUGIN_INSTALL_TIMEOUT_MS,
          request: ({ client, headers }) => client.install({ headers, payload: input }),
        }),
    }),
    toggle: createEnvironmentCommand(runtime, {
      label: "environment-data:plugins:toggle",
      execute: (input: EnvironmentPluginToggleRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "plugins",
          method: "POST",
          url: (urls) => urls.toggle(),
          timeoutMs: PLUGIN_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.toggle({ headers, payload: input }),
        }),
    }),
    uninstall: createEnvironmentCommand(runtime, {
      label: "environment-data:plugins:uninstall",
      execute: (input: EnvironmentPluginUninstallRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "plugins",
          method: "POST",
          url: (urls) => urls.uninstall(),
          timeoutMs: PLUGIN_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.uninstall({ headers, payload: input }),
        }),
    }),
    reload: createEnvironmentCommand(runtime, {
      label: "environment-data:plugins:reload",
      execute: (_input: null) =>
        executeConnectedEnvironmentHttpRequest({
          group: "plugins",
          method: "POST",
          url: (urls) => urls.reload(),
          timeoutMs: PLUGIN_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.reload({ headers }),
        }),
    }),
  };
}
