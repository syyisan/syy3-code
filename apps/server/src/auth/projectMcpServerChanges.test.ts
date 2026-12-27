import {
  DEFAULT_SERVER_SETTINGS,
  McpServerOAuth,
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
    ["a startup choice", { ...seen.mcpServers, notes: { ...notes([kept, level]), eager: true } }],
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

  const client = {
    clientId: "mine",
    issuer: "https://accounts.example.test",
    tokenEndpoint: "https://tokens.example.test/token",
    clientSecret: { value: "", sensitive: true, valueRedacted: true },
  } satisfies McpServerOAuth;
  const mail = (oauth?: McpServerOAuth): McpServerProjectOverride => ({
    enabled: true,
    transport: {
      type: "http",
      url: "https://mail.example.test/mcp",
      headers: [],
      ...(oauth && { oauth }),
    },
  });
  const withMail = (mcpServer: McpServerProjectOverride): ServerSettings => ({
    ...settings,
    projectSettingsOverrides: { [projectId]: { mcpServers: { mail: mcpServer } } },
  });
  const changesMail = (from: McpServerProjectOverride, to: McpServerProjectOverride) =>
    changesProjectMcpServers(withMail(from), {
      projectSettingsOverrides: { [projectId]: { mcpServers: { mail: to } } },
    });

  it("catches a change to any part of a server's OAuth client", () => {
    const { clientSecret, ...addresses } = client;
    const edits: Record<keyof McpServerOAuth, ReadonlyArray<McpServerOAuth>> = {
      clientId: [{ ...client, clientId: "theirs" }],
      issuer: [
        { ...client, issuer: "https://attacker.example.test" },
        { clientId: "mine", tokenEndpoint: client.tokenEndpoint, clientSecret },
      ],
      tokenEndpoint: [
        { ...client, tokenEndpoint: "https://attacker.example.test/token" },
        { clientId: "mine", issuer: client.issuer, clientSecret },
      ],
      clientSecret: [
        addresses,
        { ...client, clientSecret: { ...clientSecret, value: "typed" } },
        { ...client, clientSecret: { value: "", sensitive: true } },
        { ...client, clientSecret: { ...clientSecret, storedAs: { server: "docs" } } },
      ],
    };
    // A field added to the client later has to be compared as well.
    expect(Object.keys(edits).toSorted()).toEqual(Object.keys(McpServerOAuth.fields).toSorted());
    for (const edit of Object.values(edits).flat()) {
      expect(changesMail(mail(client), mail(edit)), JSON.stringify(edit)).toBe(true);
    }
    expect(changesMail(mail(), mail(client))).toBe(true);
    expect(changesMail(mail(client), mail(client))).toBe(false);
  });

  it("lets an older client send a server back without the OAuth client it doesn't know", () => {
    expect(changesMail(mail(client), mail())).toBe(false);
  });

  it("lets an older client send a server back without the startup choice it doesn't know", () => {
    const stored: ServerSettings = {
      ...settings,
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { notes: { ...notes(), eager: true } } },
      },
    };
    const sends = (notes: McpServerProjectOverride) =>
      changesProjectMcpServers(stored, {
        projectSettingsOverrides: { [projectId]: { mcpServers: { notes } } },
      });
    expect(sends(notes([kept, level]))).toBe(false);
    expect(sends({ ...notes([kept, level]), eager: false })).toBe(true);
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
