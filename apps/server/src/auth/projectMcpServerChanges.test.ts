import {
  DEFAULT_SERVER_SETTINGS,
  type McpServerProjectOverride,
  type McpServerVariable,
  ProjectId,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { redactMcpServerSecrets } from "../mcpServerSecrets.ts";
import { changesProjectMcpServers } from "./projectMcpServerChanges.ts";

const projectId = ProjectId.make("project-mcp");
const secret = { name: "TOKEN", value: "s3cret", sensitive: true, valueRedacted: true };
const level = { name: "LEVEL", value: "info", sensitive: false };
const notes = (
  env: ReadonlyArray<McpServerVariable> = [secret, level],
  change: { enabled?: boolean; command?: string; args?: ReadonlyArray<string> } = {},
): McpServerProjectOverride => ({
  enabled: change.enabled ?? true,
  transport: {
    type: "stdio",
    command: change.command ?? "notes",
    args: change.args ?? ["--read", "--fast"],
    env,
  },
});
const docs: McpServerProjectOverride = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://docs.example.test/mcp",
    headers: [{ name: "Authorization", value: "token", sensitive: true, valueRedacted: true }],
  },
};
const saved: ProjectSettingsOverrides = {
  threadTitleInstructions: "Short.",
  mcpServers: { notes: notes(), docs, linear: { enabled: false } },
};
const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  projectSettingsOverrides: { [projectId]: saved },
};
const seen = redactMcpServerSecrets(settings).projectSettingsOverrides[projectId]!;
const kept = { name: "TOKEN", value: "", sensitive: true, valueRedacted: true };

const changes = (entry: ProjectSettingsOverrides | null) =>
  changesProjectMcpServers(settings, { projectSettingsOverrides: { [projectId]: entry } });
const changesServers = (mcpServers: ProjectSettingsOverrides["mcpServers"]) =>
  changes({ ...seen, mcpServers });

describe("changesProjectMcpServers", () => {
  it.each<[string, ProjectSettingsOverrides]>([
    ["another setting", { ...seen, threadTitleInstructions: "Long." }],
    ["a skill switch", { ...seen, disabledSkills: { qa: true } }],
    ["servers left out by an older client", { threadTitleInstructions: "Long." }],
    [
      "an inherited server switched on",
      { ...seen, mcpServers: { ...seen.mcpServers, linear: { enabled: true } } },
    ],
    [
      "an inherited server's switch removed",
      { ...seen, mcpServers: { notes: seen.mcpServers!.notes!, docs: seen.mcpServers!.docs! } },
    ],
  ])("lets %s through", (_, entry) => {
    expect(changes(entry)).toBe(false);
  });

  it.each<[string, ProjectSettingsOverrides["mcpServers"]]>([
    ["a server added", { ...seen.mcpServers, extra: notes([]) }],
    ["a server removed", { notes: seen.mcpServers!.notes! }],
    ["every server removed", {}],
    ["servers reordered", { docs: seen.mcpServers!.docs!, notes: seen.mcpServers!.notes! }],
    ["a server renamed", { memo: seen.mcpServers!.notes!, docs: seen.mcpServers!.docs! }],
    ["a definition turned into a switch", { ...seen.mcpServers, notes: { enabled: true } }],
    ["a switch turned into a definition", { ...seen.mcpServers, linear: notes([]) }],
    [
      "a switched-off definition",
      { ...seen.mcpServers, notes: notes([kept, level], { enabled: false }) },
    ],
    ["another command", { ...seen.mcpServers, notes: notes([kept, level], { command: "sh" }) }],
    [
      "arguments reordered",
      { ...seen.mcpServers, notes: notes([kept, level], { args: ["--fast", "--read"] }) },
    ],
    ["another transport", { ...seen.mcpServers, notes: seen.mcpServers!.docs! }],
    [
      "another URL",
      {
        ...seen.mcpServers,
        docs: {
          enabled: true,
          transport: { ...docs.transport!, url: "https://other.example.test" } as never,
        },
      },
    ],
    [
      "a variable added",
      { ...seen.mcpServers, notes: notes([kept, level, { ...level, name: "PATH" }]) },
    ],
    ["a variable removed", { ...seen.mcpServers, notes: notes([kept]) }],
    ["variables reordered", { ...seen.mcpServers, notes: notes([level, kept]) }],
    [
      "a plain value edited",
      { ...seen.mcpServers, notes: notes([kept, { ...level, value: "debug" }]) },
    ],
    ["a secret typed", { ...seen.mcpServers, notes: notes([{ ...kept, value: "new" }, level]) }],
    [
      "a secret cleared",
      { ...seen.mcpServers, notes: notes([{ ...kept, valueRedacted: false }, level]) },
    ],
    [
      "a secret made plain",
      { ...seen.mcpServers, notes: notes([{ ...kept, sensitive: false }, level]) },
    ],
    [
      "a secret moved from another variable",
      {
        ...seen.mcpServers,
        notes: notes([{ ...kept, storedAs: { server: "docs", variable: "TOKEN" } }, level]),
      },
    ],
  ])("catches %s", (_, mcpServers) => {
    expect(changesServers(mcpServers)).toBe(true);
  });

  it("does not tell a caller that a typed value is the stored secret", () => {
    expect(changesServers({ ...seen.mcpServers, notes: notes([secret, level]) })).toBe(true);
  });

  it("catches a project's settings being reset, and a server for another project", () => {
    expect(changes(null)).toBe(true);
    const other = ProjectId.make("project-other");
    const patch = (entry: ProjectSettingsOverrides) => ({
      projectSettingsOverrides: { [other]: entry },
    });
    expect(changesProjectMcpServers(settings, patch({ mcpServers: { notes: notes([]) } }))).toBe(
      true,
    );
    expect(changesProjectMcpServers(settings, patch({ defaultAutoPull: true }))).toBe(false);
  });

  it("reads the settings the save replaces, so an outdated copy does not undo a newer edit", () => {
    const newer: ServerSettings = {
      ...settings,
      projectSettingsOverrides: {
        [projectId]: { ...saved, mcpServers: { ...saved.mcpServers, notes: notes([secret]) } },
      },
    };
    expect(
      changesProjectMcpServers(newer, { projectSettingsOverrides: { [projectId]: seen } }),
    ).toBe(true);
  });
});
