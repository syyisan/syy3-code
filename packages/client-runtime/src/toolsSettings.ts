import {
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EnvironmentId,
  isManagedSettingPath,
  isSuggestedMcpServerName,
  type ManagedPolicySummary,
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpGatewayServer,
  type McpServerProjectOverride,
  type McpStartupFailure,
  mcpServerTransportSummary,
  type McpServerTransport,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  canTurnOffAgentMcpServer,
  isAgentMcpServerOff,
  isT3McpServer,
  hasMcpVariable,
} from "@t3tools/shared/agentTools";
import { fileDisplayName } from "@t3tools/shared/path";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import type { EnvironmentPresentation } from "./connection/index.ts";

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
  | "cannot-sign-in"
  | "variable-address";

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
  if (listed.unavailable === "insecure-address") {
    const { headers, oauth, url } = config.transport;
    if (!hasMcpVariable(url)) return "cannot-sign-in";
    return headers.length > 0 && oauth === undefined ? "headers" : "variable-address";
  }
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

/**
 * Saves one server: a project's own, or the environment's without `projectId`. `eager` changes
 * whether a command server starts with every session.
 */
export const saveMcpServerPatch = (
  name: string,
  server: McpServerConfigWrite,
  projectId: ProjectId | undefined,
  eager?: boolean,
): ServerSettingsPatch =>
  projectId === undefined
    ? {
        mcpServers: { [name]: server },
        ...(eager !== undefined && { setMcpServerEager: { name, eager } }),
      }
    : {
        setProjectMcpServer: {
          projectId,
          name,
          server: { ...server, ...(eager !== undefined && { eager }) },
        },
      };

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

/** Whether the user picks which command servers start with every session. Without the gateway all do. */
export const canSetMcpStartup = (policy: ManagedPolicySummary | undefined) =>
  policy?.limits?.mcpGateway !== false && !isManagedSettingPath(policy, "eagerMcpServers");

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
// references by value too; written values never come here, so `notSavedAs` says when those differ.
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
      server.notSavedAs?.includes(name) !== true &&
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

/** An MCP server an agent couldn't start in a thread, and the provider that reported it. */
export interface McpServerFailure extends McpStartupFailure {
  readonly instanceId: ProviderInstanceId;
  readonly provider: string;
}

/** What the environment's enabled agents couldn't start, without the servers turned off since. */
function mcpServerFailures(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<McpServerFailure> {
  return providers.flatMap((provider) =>
    !provider.enabled
      ? []
      : (provider.mcpStartupFailures ?? [])
          .filter(
            ({ name, definedBy }) => definedBy !== "agent" || !isAgentMcpServerOff(settings, name),
          )
          .map((failure) => ({
            ...failure,
            instanceId: provider.instanceId,
            provider: provider.displayName ?? provider.driver,
          })),
  );
}

export interface EnvironmentMcpFailures {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Empty when every server started, so that differs from an environment that can't be asked. */
  readonly failures: ReadonlyArray<McpServerFailure>;
}

/** What the connected environments' agents couldn't start. */
export function createMcpFailuresAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
}): Atom.Atom<ReadonlyArray<EnvironmentMcpFailures>> {
  return Atom.make((get) => {
    const presentations = get(input.presentationsAtom);
    return [...get(input.providersByEnvironmentAtom)].flatMap(([environmentId, providers]) => {
      const environment = presentations.get(environmentId);
      const settings = environment?.serverConfig?.settings;
      if (environment?.connection.phase !== "connected" || !settings) return [];
      return [
        {
          environmentId,
          label: environment.entry.target.label,
          failures: mcpServerFailures(settings, providers),
        },
      ];
    });
  }).pipe(Atom.withLabel("environment-mcp-failures"));
}

/**
 * One environment's failures. With projects selected, only theirs and those of servers every
 * project gets, without the ones these projects turned off or replaced.
 */
export function mcpFailuresInScope(
  environments: ReadonlyArray<EnvironmentMcpFailures>,
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<ProjectId> | null,
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> | null,
): ReadonlyArray<McpServerFailure> {
  const failures =
    environments.find((entry) => entry.environmentId === environmentId)?.failures ?? [];
  return projectIds === null
    ? failures
    : failures.filter(({ name, definedBy, projectId }) =>
        projectId === null
          ? definedBy !== "settings" ||
            settings === null ||
            projectIds.some((id) => configOf(inheritedMcpServers(settings, id), name)?.enabled)
          : projectIds.includes(projectId),
      );
}

/** The patch that turns a failed server off, or null when settings can't stop it from loading. */
export function turnOffFailedMcpServerPatch(
  settings: ServerSettings,
  { name, definedBy, projectId, canDisable }: McpServerFailure,
): ServerSettingsPatch | null {
  switch (definedBy) {
    case "settings":
      return switchMcpServerPatch(settings, name, false, undefined);
    case "project":
      return projectId === null ? null : switchMcpServerPatch(settings, name, false, projectId);
    case "agent":
      return canDisable && !isT3McpServer(settings, name)
        ? { setAgentMcpServerOff: { name, off: true } }
        : null;
  }
}

/** The setting that turns a failed server off, which an administrator's policy can lock. */
export function mcpFailureSettingPath({ name, definedBy }: McpServerFailure): string {
  return definedBy === "agent" ? "disabledAgentMcpServers" : `mcpServers.${name}`;
}

/** Which of an agent's own server's agents can run without it, once T3 is told to. */
export function agentMcpServerSwitch(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  { name, sources }: Pick<AgentMcpServer, "name" | "sources">,
) {
  if (isT3McpServer(settings, name)) return null;
  const agents = [...new Map(sources.map((source) => [source.driver, source.agent])).entries()];
  const stays = agents.filter(([driver]) => !canTurnOffAgentMcpServer(driver, name));
  return stays.length === agents.length
    ? null
    : { stillStartedBy: stays.map(([, agent]) => agent) };
}

/** The filter's value for servers from every agent. */
export const ALL_AGENTS = "all";

/** What "Found in your agents" lists for the chosen agent. */
export function agentMcpServerList(
  servers: ReadonlyArray<AgentMcpServer>,
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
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
  // A server turned off may come from a file T3 doesn't read, such as a plugin's.
  const found = new Set(servers.map((server) => server.name));
  return {
    agents,
    shown,
    servers: sortAgentMcpServers(
      servers.filter(
        (server) =>
          shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
      ),
      settings.mcpServers,
    ),
    unlisted:
      shown === ALL_AGENTS
        ? settings.disabledAgentMcpServers.filter(
            (name) => isAgentMcpServerOff(settings, name) && !found.has(name),
          )
        : [],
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
