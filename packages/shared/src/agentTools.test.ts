import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
  type McpServerConfig,
  sameMcpServerOrigin,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyThreadToolOverrides, withThreadToolOverride } from "./agentTools.ts";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

const linear: McpServerConfig = {
  enabled: true,
  transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
};
const supabase: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@supabase/mcp-server-supabase"],
    env: [{ name: "SUPABASE_ACCESS_TOKEN", value: "env-token", sensitive: true }],
  },
};

describe("project tools overrides", () => {
  it("merges servers per name so environment servers still reach the project", () => {
    const projectSupabase: McpServerConfig = {
      enabled: true,
      transport: { ...supabase.transport, args: ["--project-ref", "project-db"] } as never,
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { linear, supabase, sentry: linear },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            // Replaces the environment's server of the same name.
            supabase: projectSupabase,
            // Switches an inherited server off without restating it.
            sentry: { enabled: false },
            // A switch for a server the environment no longer has is ignored,
            // including names an object inherits.
            removed: { enabled: true },
            constructor: { enabled: true },
            playwright: {
              enabled: true,
              transport: { type: "stdio", command: "npx", args: ["@playwright/mcp"], env: [] },
            },
          },
        },
      },
    } satisfies ServerSettings;

    const resolved = resolveProjectSettings(settings, projectId);

    expect(resolved.sources.mcpServers).toBe("project");
    expect(resolved.settings.mcpServers).toEqual({
      linear,
      supabase: projectSupabase,
      sentry: { ...linear, enabled: false },
      playwright: {
        enabled: true,
        transport: { type: "stdio", command: "npx", args: ["@playwright/mcp"], env: [] },
      },
    });
  });

  it("turns skills off and back on per project over the environment list", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["grill-me", "prepare-pr"],
      projectSettingsOverrides: {
        [projectId]: { disabledSkills: { "prepare-pr": false, "expo-deployment": true } },
      },
    } satisfies ServerSettings;

    expect(resolveProjectSettings(settings, projectId).settings.disabledSkills).toEqual([
      "expo-deployment",
      "grill-me",
    ]);
    expect(resolveProjectSettings(settings, null).settings.disabledSkills).toEqual([
      "grill-me",
      "prepare-pr",
    ]);
  });
});

describe("thread tool overrides", () => {
  const effective = {
    disabledSkills: ["Playwright"],
    mcpServers: { linear: { ...linear, enabled: false }, supabase },
  };

  it("lets a thread switch servers and skills either way, skipping servers settings lack", () => {
    expect(
      applyThreadToolOverrides(effective, {
        mcpServers: { linear: true, supabase: false, missing: true },
        skills: { playwright: true, "grill-me": false },
      }),
    ).toEqual({
      disabledSkills: ["grill-me"],
      mcpServers: { linear, supabase: { ...supabase, enabled: false } },
    });
  });

  it("drops a switch that matches settings, so the thread follows settings again", () => {
    expect(
      withThreadToolOverride(
        { skills: { "grill-me": false } },
        "mcpServers",
        "linear",
        true,
        false,
      ),
    ).toEqual({ skills: { "grill-me": false }, mcpServers: { linear: true } });
    expect(
      withThreadToolOverride(
        { mcpServers: { linear: true } },
        "mcpServers",
        "linear",
        false,
        false,
      ),
    ).toEqual({});
    // Skill names ignore case, as the sessions read them.
    expect(
      withThreadToolOverride({ skills: { Playwright: false } }, "skills", "playwright", true, true),
    ).toEqual({});
  });
});

describe("mcpServers patches", () => {
  it("replaces one server at a time and removes it with null", () => {
    const current = { ...DEFAULT_SERVER_SETTINGS, mcpServers: { linear, supabase } };
    const switched: McpServerConfig = {
      enabled: true,
      transport: { type: "http", url: "https://example.com/mcp", headers: [] },
    };

    const next = applyServerSettingsPatch(current, {
      mcpServers: { supabase: switched, linear: null },
    });

    // A stdio server edited into an http one keeps no stdio fields.
    expect(next.mcpServers).toEqual({ supabase: switched });
  });

  it("sets or removes one project server and keeps the rest of the project's entry", () => {
    const other = ProjectId.make("project-b");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { linear },
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, mcpServers: { linear: { enabled: false } } },
        [other]: { mcpServers: { supabase } },
      },
    };

    const added = applyServerSettingsPatch(current, {
      setProjectMcpServer: { projectId, name: "supabase", server: supabase },
    });
    expect(added.mcpServers).toEqual({ linear });
    expect(added.projectSettingsOverrides).toEqual({
      ...current.projectSettingsOverrides,
      [projectId]: {
        defaultAutoPull: false,
        mcpServers: { linear: { enabled: false }, supabase },
      },
    });
    const replaced = applyServerSettingsPatch(added, {
      setProjectMcpServer: { projectId, name: "supabase", server: linear },
    });
    // A command edited into a URL keeps no command fields.
    expect(replaced.projectSettingsOverrides[projectId]?.mcpServers?.supabase).toEqual(linear);

    const remove = (settings: ServerSettings, project: ProjectId, name: string) =>
      applyServerSettingsPatch(settings, { removeProjectMcpServer: { projectId: project, name } });
    expect(remove(added, projectId, "supabase").projectSettingsOverrides).toEqual(
      current.projectSettingsOverrides,
    );
    // The last one leaves no empty override behind, and an unknown name changes nothing.
    expect(remove(current, projectId, "linear").projectSettingsOverrides[projectId]).toEqual({
      defaultAutoPull: false,
    });
    expect(remove(current, other, "supabase").projectSettingsOverrides).not.toHaveProperty(other);
    expect(remove(current, projectId, "missing")).toEqual(applyServerSettingsPatch(current, {}));
  });

  it("keeps an OAuth client an older client leaves out, until the URL changes or null clears it", () => {
    const oauth = { clientId: "mine", issuer: "https://accounts.example.com" };
    const http = (url: string) => ({ type: "http" as const, url, headers: [] });
    const known = {
      enabled: true,
      transport: { ...http("https://mail.example.com/mcp"), oauth },
    } satisfies McpServerConfig;
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { mail: known },
      projectSettingsOverrides: { [projectId]: { mcpServers: { mail: known } } },
    };
    const same = { enabled: false, transport: http("https://mail.example.com/mcp") };
    const moved = { enabled: false, transport: http("https://mail.example.com/v2") };
    const cleared = { enabled: false, transport: { ...same.transport, oauth: null } };
    const kept = { enabled: false, transport: known.transport };
    const saves = [
      (server: typeof same | typeof cleared) =>
        applyServerSettingsPatch(current, { mcpServers: { mail: server } }).mcpServers,
      (server: typeof same | typeof cleared) =>
        applyServerSettingsPatch(current, {
          setProjectMcpServer: { projectId, name: "mail", server },
        }).projectSettingsOverrides[projectId]?.mcpServers,
    ];
    for (const save of saves) {
      expect(save(same)).toEqual({ mail: kept });
      expect(save(moved)).toEqual({ mail: moved });
      expect(save(cleared)).toEqual({ mail: same });
    }
    // Clients that send a project's whole entry back.
    const entry = (server: typeof same | typeof cleared) =>
      applyServerSettingsPatch(
        current,
        // As the environment reads what a client sends.
        decodePatch({
          projectSettingsOverrides: { [projectId]: { mcpServers: { mail: server } } },
        }),
      ).projectSettingsOverrides[projectId]?.mcpServers;
    expect(entry(same)).toEqual({ mail: kept });
    expect(entry(moved)).toEqual({ mail: moved });
    expect(entry(cleared)).toEqual({ mail: same });
  });

  it("holds a saved secret to the server's origin", () => {
    const saved = "https://mail.example.com/mcp";
    expect(sameMcpServerOrigin(saved, "https://mail.example.com/v2")).toBe(true);
    for (const next of [
      "http://mail.example.com/mcp",
      "https://mail.example.com:8443/mcp",
      "https://mail.example.org/mcp",
      "https://mail.example.com@attacker.example/mcp",
      "https://${HOST}/mcp",
      "not an address",
    ]) {
      expect(sameMcpServerOrigin(saved, next), next).toBe(false);
    }
    expect(sameMcpServerOrigin("https://${HOST}/mcp", "https://${HOST}/mcp")).toBe(true);
    expect(sameMcpServerOrigin("https://${HOST}/mcp", "https://${host}/mcp")).toBe(false);
  });

  it("needs provider management to define a server", () => {
    expect(requiredScopesForServerSettingsPatch({ mcpServers: { linear } })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ disabledSkills: ["grill-me"] })).toEqual([
      AuthSettingsWriteScope,
    ]);
  });

  it("rejects T3's own server name", () => {
    const decode = Schema.decodeUnknownExit(ServerSettings);
    expect(decode({ mcpServers: { "t3-code": linear } })._tag).toBe("Failure");
    expect(decode({ mcpServers: { linear } })._tag).toBe("Success");
  });
});
