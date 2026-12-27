import {
  type AgentMcpServer,
  type AgentMcpServerSource,
  isSuggestedMcpServerName,
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpGatewayServer,
  type McpServerProjectOverride,
  mcpServerTransportSummary,
  type McpServerTransport,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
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
function projectMcpServerConfigs(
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

/** A server as a project's threads get it: the project's own, or the environment's. */
export const mcpServerForProject = (
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> | null,
  projectId: ProjectId | undefined,
  name: string,
): McpServerConfig | undefined =>
  (projectId === undefined ? undefined : configOf(mcpServerConfigs(settings, projectId), name)) ??
  configOf(settings?.mcpServers ?? {}, name);

/** What a server's row says about its sign-in. `checking` until the environment lists it. */
export type McpServerStatus =
  | "checking"
  | "local"
  | "signed-in"
  | "needs-sign-in"
  | "headers"
  | "no-sign-in"
  | "unreachable"
  | "untrusted-certificate"
  | "cannot-sign-in";

/**
 * A listed server's status, or undefined when there is nothing to say: it is off, or a policy keeps
 * the environment from signing in at all, which is said once for the list.
 */
export function mcpServerStatus(
  config: McpServerConfig,
  listed: McpGatewayServer | undefined,
): McpServerStatus | undefined {
  if (config.transport.type === "stdio") return "local";
  // The list can be older than the settings: a row never offers the sign-in of another address.
  if (listed?.summary !== mcpServerTransportSummary(config.transport)) return "checking";
  if (listed.unavailable === "insecure-address") return "cannot-sign-in";
  if (listed.signIn === "signed-in") return "signed-in";
  if (listed.unavailable !== undefined) return undefined;
  switch (listed.signIn) {
    case "signed-out":
      return "needs-sign-in";
    case "unreachable":
      return listed.unreachableReason ?? "unreachable";
    case "no-sign-in":
      return config.transport.headers.length > 0 ? "headers" : "no-sign-in";
  }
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

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers pair up one to one by name (HTTP header names ignore case), and `${NAME}`
// references by value too; a written value is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const theirs = variablesOf(found);
  const remaining = [...variablesOf(saved)];
  if (remaining.length !== theirs.length) return false;
  const key = (name: string) => (found.type === "http" ? name.toLowerCase() : name);
  // Pair exact values first so a sensitive entry, which matches any value, can't take their partner.
  const ordered = [
    ...theirs.filter((variable) => !variable.sensitive),
    ...theirs.filter((variable) => variable.sensitive),
  ];
  return ordered.every((variable) => {
    const match = remaining.findIndex(
      (own) =>
        key(own.name) === key(variable.name) &&
        (variable.sensitive || own.value === variable.value),
    );
    if (match === -1) return false;
    remaining.splice(match, 1);
    return true;
  });
}

/**
 * Added when the environment has the server at the same address and variables under the agent's
 * name, or the `-<n>` name an import picks when that one is taken; a different server sharing the
 * name is still offered.
 */
export function isAgentMcpServerAdded(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerAdded(server, configs) ? 1 : 0;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** The filter's value for servers from every agent. */
export const ALL_AGENTS = "all";

/** What "Found in your agents" lists for the chosen agent. */
export function agentMcpServerList(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
  agentFilter: string,
) {
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      servers
        .flatMap((server) => server.sources)
        .map((source) => [source.driver as string, source]),
    ).values(),
  ];
  // An agent whose servers are gone falls back to all of them.
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : ALL_AGENTS;
  return {
    agents,
    shown,
    servers: sortAgentMcpServers(
      servers.filter(
        (server) =>
          shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
      ),
      configs,
    ),
  };
}

/** Short label for the From column, using project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
