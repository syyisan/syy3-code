import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { expect, it } from "vite-plus/test";

import {
  inheritedMcpServers,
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
