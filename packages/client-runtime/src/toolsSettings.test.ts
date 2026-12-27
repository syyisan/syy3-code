import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  ALL_AGENTS,
  agentMcpServerList,
  createMcpFailuresAtom,
  inheritedMcpServers,
  isAgentMcpServerAdded,
  mcpFailuresInScope,
  mcpServerConfigs,
  mcpServerConflict,
  mcpServerStatus,
  switchMcpServerPatch,
  turnOffFailedMcpServerPatch,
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
  it("takes the environment's word on a server that holds another one's values", () => {
    const server = { ...agentServer("tracker"), notSavedAs: ["tracker"] };
    expect(isAgentMcpServerAdded(server, { tracker: savedServer })).toBe(false);
    expect(isAgentMcpServerAdded(server, { tracker: savedServer, "tracker-2": savedServer })).toBe(
      true,
    );
  });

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
    agentMcpServerList(
      servers,
      { ...DEFAULT_SERVER_SETTINGS, mcpServers: { added: savedServer } },
      filter,
    ).servers.map(({ name }) => name);
  expect(names(ALL_AGENTS)).toEqual(["new", "other", "added", "old"]);
  expect(names("cursor")).toEqual(["other"]);
  // An agent whose servers are gone leaves the filter.
  expect(names("claudeAgent")).toEqual(["new", "other", "added", "old"]);
});

it("keeps a way back for servers turned off that no config names", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { mail },
    disabledAgentMcpServers: ["found", "plugin", "mail"],
  };
  const servers = [
    {
      ...agentServer("found"),
      sources: [{ agent: "Codex", driver: "codex", file: "~/codex" }] as never,
    },
  ];
  // `mail` is the environment's own now, with a switch of its own.
  expect(agentMcpServerList(servers, settings, ALL_AGENTS).unlisted).toEqual(["plugin"]);
  expect(agentMcpServerList(servers, settings, "codex").unlisted).toEqual([]);
});

describe("MCP startup failures", () => {
  const laptop = EnvironmentId.make("laptop");
  const failure = {
    name: "tracker",
    canDisable: true,
    definedBy: "agent",
    projectId: null,
  } as const;
  const failuresOf = (options: {
    readonly phase?: string;
    readonly enabled?: boolean;
    readonly settings?: Partial<ServerSettings>;
  }) => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, ...options.settings };
    const atom = createMcpFailuresAtom({
      presentationsAtom: Atom.make(
        new Map([
          [
            laptop,
            {
              entry: { target: { label: "Laptop" } },
              connection: { phase: options.phase ?? "connected" },
              serverConfig: { settings },
            },
          ],
        ]),
      ) as never,
      providersByEnvironmentAtom: Atom.make(
        new Map([
          [
            laptop,
            [
              {
                instanceId: "claude",
                driver: "claudeAgent",
                displayName: "Claude",
                enabled: options.enabled ?? true,
                mcpStartupFailures: [failure],
              },
            ],
          ],
        ]),
      ) as never,
    });
    return AtomRegistry.make().get(atom);
  };

  it("counts only what an enabled agent still starts on a connected environment", () => {
    expect(failuresOf({})).toEqual([
      {
        environmentId: laptop,
        label: "Laptop",
        failures: [{ ...failure, instanceId: "claude", provider: "Claude" }],
      },
    ]);
    expect(failuresOf({ enabled: false })[0]?.failures).toEqual([]);
    expect(failuresOf({ settings: { disabledAgentMcpServers: ["tracker"] } })[0]?.failures).toEqual(
      [],
    );
    expect(failuresOf({ phase: "reconnecting" })).toEqual([]);
  });

  it("leaves out an environment server's failure for a project that turned it off or has its own", () => {
    const failed = {
      ...failure,
      name: "files",
      definedBy: "settings",
      instanceId: ProviderInstanceId.make("claude"),
      provider: "Claude",
    } as const;
    const environments = [{ environmentId: laptop, label: "Laptop", failures: [failed] }];
    const base: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, mcpServers: { files } };
    const off = switched(base, "files", false, projectId);
    const other = ProjectId.make("other");
    const seen = (from: ServerSettings, ids: ReadonlyArray<ProjectId> | null) =>
      mcpFailuresInScope(environments, laptop, ids, from).length;
    expect(seen(base, [projectId])).toBe(1);
    expect(seen(off, [projectId])).toBe(0);
    expect(seen(settings, [projectId])).toBe(0);
    expect(seen(off, [projectId, other])).toBe(1);
    expect(seen(off, null)).toBe(1);
  });

  it("turns a server off where it is defined", () => {
    const own = {
      ...failure,
      instanceId: ProviderInstanceId.make("claude"),
      provider: "Claude",
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [projectId]: { mcpServers: { shop: mail } } },
    };
    expect(turnOffFailedMcpServerPatch(settings, own)).toEqual({
      setAgentMcpServerOff: { name: "tracker", off: true },
    });
    expect(turnOffFailedMcpServerPatch(settings, { ...own, canDisable: false })).toBeNull();
    const ofProject = { ...own, name: "shop", definedBy: "project", projectId } as const;
    const patch = turnOffFailedMcpServerPatch(settings, ofProject);
    expect(
      applyServerSettingsPatch(settings, patch!).projectSettingsOverrides[projectId]?.mcpServers
        ?.shop?.enabled,
    ).toBe(false);
    // Removed meanwhile.
    expect(turnOffFailedMcpServerPatch(settings, { ...own, definedBy: "settings" })).toBeNull();
  });
});

describe("mcpServerStatus", () => {
  const listed = { name: "tracker", summary: transport.url } as const;
  it.each([
    [{ ...listed, signIn: "signed-in" }, "signed-in"],
    [{ ...listed, signIn: "signed-out" }, "needs-sign-in"],
    [{ ...listed, signIn: "no-sign-in" }, "no-sign-in"],
    [{ ...listed, signIn: "unreachable" }, "unreachable"],
    [
      { ...listed, signIn: "unreachable", unreachableReason: "untrusted-certificate" },
      "untrusted-certificate",
    ],
    [{ ...listed, signIn: "no-sign-in", unavailable: "insecure-address" }, "cannot-sign-in"],
    // Off, or under a policy: a sign-in still shows, so it can be signed out of.
    [{ ...listed, signIn: "signed-in", unavailable: "turned-off" }, "signed-in"],
    [{ ...listed, signIn: "signed-in", unavailable: "labs-off" }, "signed-in"],
    [{ ...listed, signIn: "no-sign-in", unavailable: "turned-off" }, undefined],
    [{ ...listed, signIn: "no-sign-in", unavailable: "labs-off" }, undefined],
    // Listed before the address changed.
    [{ ...listed, summary: "https://old.example/mcp", signIn: "signed-in" }, "checking"],
    [undefined, "checking"],
  ] as const)("reads %o as %s", (server, status) => {
    expect(mcpServerStatus(savedServer, server)).toBe(status);
  });

  it("says an address with a variable takes no sign-in, unless headers are its way in", () => {
    const url = "${TRACKER_URL:-https://tracker.example/mcp}";
    const read = (more: object) =>
      mcpServerStatus(
        { ...savedServer, transport: { ...transport, ...more, url } } as McpServerConfig,
        { name: "tracker", summary: url, signIn: "no-sign-in", unavailable: "insecure-address" },
      );
    const headers = [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }];
    expect(read({})).toBe("variable-address");
    expect(read({ headers })).toBe("headers");
    expect(read({ headers, oauth: { clientId: "mine" } })).toBe("variable-address");
  });

  it("needs no list for a command, and names headers as the way in", () => {
    expect(mcpServerStatus(files, undefined)).toBe("local");
    const transport = {
      ...mail.transport,
      headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    } as McpServerConfig["transport"];
    const summary = "https://mail.example/mcp";
    expect(
      mcpServerStatus({ enabled: true, transport }, { ...listed, summary, signIn: "no-sign-in" }),
    ).toBe("headers");
  });
});
