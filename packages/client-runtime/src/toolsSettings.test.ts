import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  ALL_AGENTS,
  agentMcpServerList,
  inheritedMcpServers,
  isAgentMcpServerAdded,
  mcpServerConfigs,
  mcpServerConflict,
  switchMcpServerPatch,
} from "./toolsSettings.ts";

const projectId = ProjectId.make("project");
const mail: McpServerConfig = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mail.example/mcp",
    headers: [],
    oauth: { clientId: "mine" },
  },
};
const files: McpServerConfig = {
  enabled: true,
  transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
};
const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: { mail, files },
  projectSettingsOverrides: { [projectId]: { mcpServers: { files, tracker: mail } } },
};
const switched = (from: ServerSettings, name: string, enabled: boolean, id?: ProjectId) => {
  const patch = switchMcpServerPatch(from, name, enabled, id);
  expect(patch).not.toBeNull();
  return applyServerSettingsPatch(from, patch!);
};

it("keeps a server's OAuth client when it is switched", () => {
  expect(switched(settings, "mail", false).mcpServers.mail).toEqual({ ...mail, enabled: false });
  const own = switched(settings, "tracker", false, projectId);
  expect(mcpServerConfigs(own, projectId).tracker).toEqual({ ...mail, enabled: false });
  expect(own.mcpServers).toEqual(settings.mcpServers);
});

it("switches an environment server for one project, and back to following the environment", () => {
  expect(Object.keys(inheritedMcpServers(settings, projectId))).toEqual(["mail"]);
  const off = switched(settings, "mail", false, projectId);
  expect(off.mcpServers.mail).toEqual(mail);
  expect(inheritedMcpServers(off, projectId).mail?.enabled).toBe(false);
  expect(mcpServerConfigs(off, projectId)).not.toHaveProperty("mail");
  expect(switched(off, "mail", true, projectId).projectSettingsOverrides).toEqual(
    settings.projectSettingsOverrides,
  );
});

it("switches nothing that is no longer there", () => {
  expect(switchMcpServerPatch(settings, "gone", true, undefined)).toBeNull();
  expect(switchMcpServerPatch(settings, "gone", true, projectId)).toBeNull();
  expect(switchMcpServerPatch(settings, "constructor", true, projectId)).toBeNull();
});

it("tells a removed or replaced server from one that was only switched", () => {
  expect(mcpServerConflict(mail, undefined)).toBe("removed");
  expect(mcpServerConflict(mail, files)).toBe("changed");
  expect(mcpServerConflict(mail, { ...mail, enabled: false })).toBeUndefined();
});

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const savedServer: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerAdded", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerAdded(server, { [imported]: savedServer })).toBe(true);
      expect(
        isAgentMcpServerAdded(server, {
          [imported]: {
            ...savedServer,
            transport: { ...transport, url: "https://other.example/mcp" },
          },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerAdded(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});

it("lists the chosen agent's servers, with the ones left to add first", () => {
  const from = (driver: string) => [{ agent: driver, driver, file: `~/${driver}` }] as never;
  const servers = [
    { ...agentServer("added"), sources: from("codex") },
    { ...agentServer("old"), transport: undefined, sources: from("codex") },
    { ...agentServer("new"), sources: from("codex") },
    { ...agentServer("other"), sources: from("cursor") },
  ] as ReadonlyArray<AgentMcpServer>;
  const names = (filter: string) =>
    agentMcpServerList(servers, { added: savedServer }, filter).servers.map(({ name }) => name);
  expect(names(ALL_AGENTS)).toEqual(["new", "other", "added", "old"]);
  expect(names("cursor")).toEqual(["other"]);
  // An agent whose servers are gone leaves the filter.
  expect(names("claudeAgent")).toEqual(["new", "other", "added", "old"]);
});
