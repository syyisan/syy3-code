import type {
  McpStartupFailure,
  ProjectId,
  ProviderInstanceId,
  ServerSettings,
  ThreadToolOverrides,
} from "@t3tools/contracts";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers">;
type OverrideKind = keyof ThreadToolOverrides;

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/** The overrides that leave a tool out, without the ones that turn one on. */
export function onlySwitchedOff(overrides: ThreadToolOverrides): ThreadToolOverrides {
  const off = (switches: Readonly<Record<string, boolean>> | undefined) =>
    Object.fromEntries(Object.entries(switches ?? {}).filter(([, on]) => !on));
  return { mcpServers: off(overrides.mcpServers), skills: off(overrides.skills) };
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = mergeProjectDisabledSkills(
    effective.disabledSkills,
    Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
  );
  return { ...effective, mcpServers, disabledSkills };
}

/**
 * A thread's overrides with one switch set. A switch that matches what
 * settings give is dropped, so the thread follows settings again.
 */
export function withThreadToolOverride(
  overrides: ThreadToolOverrides | undefined,
  kind: OverrideKind,
  name: string,
  on: boolean,
  settingsEnabled: boolean,
): ThreadToolOverrides {
  // Skill names match ignoring case, so a reset clears every spelling of one.
  const same = (key: string) =>
    kind === "skills" ? key.toLowerCase() === name.toLowerCase() : key === name;
  const rest = Object.fromEntries(
    Object.entries(overrides?.[kind] ?? {}).filter(([key]) => !same(key)),
  );
  const switches = on === settingsEnabled ? rest : { ...rest, [name]: on };
  const { [kind]: _kind, ...others } = overrides ?? {};
  return Object.keys(switches).length === 0 ? others : { ...others, [kind]: switches };
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some((project) => {
      const servers = project?.mcpServers ?? {};
      return Object.hasOwn(servers, name) && servers[name]?.transport !== undefined;
    })
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const servers =
    projectId == null ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;
  const own = servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

/**
 * Whether T3 can start this agent without its own server `name`. Only Claude and Codex take that at
 * launch, and Codex's `-c mcp_servers.<name>.enabled` can't address a name with a dot.
 */
export function canTurnOffAgentMcpServer(driver: string, name: string): boolean {
  if (name.trim() === "") return false;
  return driver === "claudeAgent" || (driver === "codex" && !name.includes("."));
}

/** One startup failure's identity. A server that fails for another reason is another failure. */
export const mcpFailureKey = ({
  instanceId,
  name,
  definedBy,
  projectId,
  reason,
  signIn,
}: McpStartupFailure & { readonly instanceId: ProviderInstanceId }): string =>
  JSON.stringify([instanceId, name, definedBy, projectId, signIn ? "sign-in" : (reason ?? null)]);

/** `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's. */
export const MCP_VARIABLE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** T3 signs in only to an address written out in full, so what it signed in to can't change unseen. */
export const hasMcpVariable = (text: string): boolean => text.search(MCP_VARIABLE) !== -1;
