import type {
  McpServerConfig,
  McpServerConfigWrite,
  McpServerProjectOverride,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf<Config extends McpServerProjectOverride>(
  configs: Readonly<Record<string, Config>>,
  name: string,
): Config | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
}

/** A project's entries, those that only switch an environment server included. */
const projectEntries = (
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerProjectOverride>> =>
  settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {};

/** A project's own servers. An entry without a transport only switches the environment's server. */
export function projectMcpServerConfigs(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig>> {
  return Object.fromEntries(
    Object.entries(projectEntries(settings, projectId)).flatMap(([name, { transport, ...entry }]) =>
      transport === undefined ? [] : [[name, { ...entry, transport }]],
    ),
  );
}

/** The servers of one list: a project's own, or the environment's without `projectId`. */
export const mcpServerConfigs = (
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> | null,
  projectId: ProjectId | undefined,
): Readonly<Record<string, McpServerConfig>> =>
  projectId === undefined
    ? (settings?.mcpServers ?? {})
    : projectMcpServerConfigs(settings, projectId);

/** The environment's servers a project gets, without the ones it replaces with its own. */
export function inheritedMcpServers(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig>> {
  const entries = projectEntries(settings, projectId);
  return Object.fromEntries(
    Object.entries(settings.mcpServers).flatMap(([name, config]) => {
      const entry = configOf(entries, name);
      return entry?.transport === undefined
        ? [[name, { ...config, enabled: entry?.enabled ?? config.enabled }]]
        : [];
    }),
  );
}

/** Saves one server: a project's own, or the environment's without `projectId`. */
export const saveMcpServerPatch = (
  name: string,
  server: McpServerConfigWrite,
  projectId: ProjectId | undefined,
): ServerSettingsPatch =>
  projectId === undefined
    ? { mcpServers: { [name]: server } }
    : { setProjectMcpServer: { projectId, name, server } };

export const removeMcpServerPatch = (
  name: string,
  projectId: ProjectId | undefined,
): ServerSettingsPatch =>
  projectId === undefined
    ? { mcpServers: { [name]: null } }
    : { removeProjectMcpServer: { projectId, name } };

/**
 * Switches a listed server. An `oauth` left out stays, so a switch never carries an old one back.
 * The environment's own choice needs no entry in a project, and so follows it from then on.
 */
export function switchMcpServerPatch(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
  enabled: boolean,
  projectId: ProjectId | undefined,
): ServerSettingsPatch | null {
  const own = configOf(mcpServerConfigs(settings, projectId), name);
  if (own !== undefined) {
    const { transport } = own;
    if (transport.type === "stdio") return saveMcpServerPatch(name, { ...own, enabled }, projectId);
    const { oauth: _kept, ...http } = transport;
    return saveMcpServerPatch(name, { enabled, transport: http }, projectId);
  }
  const inherited = configOf(settings.mcpServers, name);
  if (projectId === undefined || inherited === undefined) return null;
  return inherited.enabled === enabled
    ? removeMcpServerPatch(name, projectId)
    : { setProjectMcpServer: { projectId, name, server: { enabled } } };
}

/**
 * Whether a server is still the one that was on screen. Another client or an agent can remove it or
 * put a different one under its name, and saving would undo that.
 */
export function mcpServerConflict(
  shown: McpServerConfig,
  current: McpServerConfig | undefined,
): "removed" | "changed" | undefined {
  if (current === undefined) return "removed";
  return Equal.equals(shown.transport, current.transport) ? undefined : "changed";
}
