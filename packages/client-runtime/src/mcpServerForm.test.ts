import {
  type AgentMcpServer,
  DEFAULT_SERVER_SETTINGS,
  type McpServerConfig,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { editArgumentRow, newArgumentRow } from "./argumentRows.ts";
import {
  agentMcpServerImport,
  draftConfig,
  draftOf,
  draftProblem,
  draftStartup,
  initialDraft,
  secretsLeftBehind,
  type McpServerDraft,
} from "./mcpServerForm.ts";

const saved = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: {
      clientId: "mine",
      clientSecret: { value: "", sensitive: true, valueRedacted: true },
    },
  },
} as const satisfies McpServerConfig;
const draft = draftOf("tracker", saved.transport);
const none: ReadonlySet<string> = new Set();

describe("MCP server form", () => {
  it("saves how a command server starts only when that was chosen", () => {
    const projectId = ProjectId.make("project");
    const config = {
      enabled: true,
      transport: { type: "stdio" as const, command: "files-mcp", args: [], env: [] },
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      eagerMcpServers: ["files"],
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { files: { ...config, eager: false } } },
      },
    };
    const edit = { kind: "edit", name: "files", config } as const;
    const shared = initialDraft(edit, settings);
    const own = initialDraft({ ...edit, projectId }, settings);
    expect([shared.eager, own.eager]).toEqual([true, false]);
    expect([draftStartup(shared), draftStartup(own)]).toEqual([undefined, undefined]);
    expect(draftStartup({ ...shared, eager: false })).toBe(false);
    // A new server says so, since a removed one's choice stays under its name.
    expect(draftStartup(initialDraft({ kind: "add" }, settings))).toBe(false);
    expect(draftStartup({ ...shared, kind: "http", eager: false })).toBeUndefined();
  });

  it("leaves an untouched secret and OAuth client to the environment", () => {
    expect(draftConfig(draft, saved)).toEqual(saved);
    expect(draftProblem(draft, none)).toBeUndefined();
  });

  it("moves a saved secret when its variable is renamed", () => {
    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(draftConfig(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("carries secrets and the OAuth client along on the same origin", () => {
    const moved = { ...draft, url: "https://tracker.example/v2" };
    expect(secretsLeftBehind(moved)).toBe(false);
    expect(draftConfig(moved, saved).transport).toEqual({ ...saved.transport, url: moved.url });
  });

  it.each(["https://other.example/mcp", "http://tracker.example/mcp", "https://${HOST}/mcp"])(
    "asks for the saved secrets again on a new address: %s",
    (url) => {
      const moved = { ...draft, url };
      expect(secretsLeftBehind(moved)).toBe(true);
      expect(draftProblem(moved, none)).toMatchObject({ field: "variable", reason: "value" });
      const withHeader = {
        ...moved,
        variables: moved.variables.map((variable) => ({ ...variable, value: "new" })),
      };
      expect(draftProblem(withHeader, none)).toEqual({ field: "clientSecret", reason: "missing" });
      const retyped = { ...withHeader, oauth: { ...moved.oauth, clientSecret: "retyped" } };
      expect(draftProblem(retyped, none)).toBeUndefined();
      expect(draftConfig(retyped, saved).transport).toEqual({
        type: "http",
        url,
        headers: [{ name: "Authorization", value: "new", sensitive: true }],
        oauth: { clientId: "mine", clientSecret: { value: "retyped", sensitive: true } },
      });
      // Back at the old address, nothing was lost.
      expect(draftProblem({ ...moved, url: saved.transport.url }, none)).toBeUndefined();
    },
  );

  it("saves a registered client, and clears it when the choice goes back to automatic", () => {
    const { oauth: _none, ...plain } = saved.transport;
    const own = draftOf("tracker", plain);
    expect(draftConfig(own).transport).not.toHaveProperty("oauth");
    const manual = {
      ...own,
      oauth: { ...own.oauth, manual: true, clientId: " id ", issuer: "https://login.example " },
    };
    expect(draftConfig(manual).transport).toMatchObject({
      oauth: { clientId: "id", issuer: "https://login.example" },
    });
    const automatic = { ...draft, oauth: { ...draft.oauth, manual: false } };
    expect(draftConfig(automatic).transport).toMatchObject({ oauth: null });
    expect(draftProblem(automatic, none)).toBeUndefined();
  });

  it.each([{ issuer: "https://other.example" }, { tokenEndpoint: "https://other.example/token" }])(
    "asks for the client secret again before it goes to another address: %o",
    (patch) => {
      const moved = { ...draft, oauth: { ...draft.oauth, ...patch } };
      expect(draftProblem(moved, none)).toEqual({ field: "clientSecret", reason: "missing" });
      expect(draftConfig(moved).transport).not.toMatchObject({
        oauth: { clientSecret: { valueRedacted: true } },
      });
      expect(
        draftProblem({ ...moved, oauth: { ...moved.oauth, clientSecret: "new" } }, none),
      ).toBeUndefined();
    },
  );

  it.each([
    [{ clientId: " " }, { field: "clientId", reason: "missing" }],
    [{ issuer: "login.example" }, { field: "issuer", reason: "invalid" }],
    [{ tokenEndpoint: "ftp://login.example" }, { field: "tokenEndpoint", reason: "invalid" }],
    // Another client never takes this one's secret, and may have none.
    [{ clientId: "other" }, undefined],
  ])("checks a registered client: %o", (patch, problem) => {
    const edited = { ...draft, oauth: { ...draft.oauth, ...patch } };
    expect(draftProblem(edited, none)).toEqual(problem);
    if (problem === undefined) {
      expect(draftConfig(edited).transport).toMatchObject({ oauth: { clientId: "other" } });
      expect(JSON.stringify(draftConfig(edited).transport)).not.toContain("clientSecret");
    }
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const notes = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(draftConfig(notes).transport).toMatchObject({ args });
    const edited = notes.args.map((row) =>
      row.value === "--label" ? { ...row, value: " x " } : row,
    );
    expect(
      draftConfig({ ...notes, args: [...edited, newArgumentRow("last"), newArgumentRow(" ")] })
        .transport,
    ).toMatchObject({ args: [" x ", "", "two\nlines", "last"] });
    const cleared = notes.args.map((row) => editArgumentRow([row], row.id, "").rows[0]!);
    expect(draftConfig({ ...notes, args: cleared }).transport).toMatchObject({ args: [] });
  });

  it("makes a row of each pasted line", () => {
    const [row, last] = [newArgumentRow("a"), newArgumentRow("z")];
    const { rows, focus } = editArgumentRow([row, last], row.id, "a\n\n--port\r\n80");
    expect(rows.map(({ value }) => value)).toEqual(["a", "--port", "80", "z"]);
    expect(focus).toBe(rows[2]?.id);
  });

  it.each([
    ["${MCP_URL:-https://tracker.example/mcp}", undefined],
    ["https://mcp.${MCP_DOMAIN}:${MCP_PORT}/mcp", undefined],
    ["https://mcp.1${MCP_DOMAIN}:8${MCP_PORT}/mcp", undefined],
    ["tracker.example/mcp?token=${MCP_TOKEN}", { field: "url", reason: "invalid" }],
    ["ftp://tracker.example", { field: "url", reason: "invalid" }],
    ["", { field: "url", reason: "missing" }],
  ])("checks the URL once its variables are filled in: %s", (url, problem) => {
    const oauth = { ...draft.oauth, manual: false };
    expect(draftProblem({ ...draft, url, variables: [], oauth }, none)).toEqual(problem);
  });

  it("works in browsers without URL.canParse", () => {
    const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
      throw new TypeError("URL.canParse is not a function");
    });
    try {
      expect(draftProblem({ ...draft, url: "https://tracker.example/v2" }, none)).toBeUndefined();
    } finally {
      canParse.mockRestore();
    }
  });

  it.each<[string, Partial<McpServerDraft>, object]>([
    ["a name in use", { name: "docs" }, { field: "name", reason: "taken" }],
    ["a reserved name", { name: "t3-code" }, { field: "name", reason: "invalid" }],
    ["no command", { kind: "stdio" }, { field: "command", reason: "missing" }],
    [
      "one header twice",
      {
        variables: [
          ...draft.variables,
          { id: -1, name: "authorization", value: "", sensitive: false },
        ],
      },
      { field: "variable", id: -1, reason: "duplicate" },
    ],
    [
      "a new secret without a value",
      { variables: [{ id: -1, name: "KEY", value: "", sensitive: true }] },
      { field: "variable", id: -1, reason: "value" },
    ],
  ])("refuses %s", (_case, patch, problem) => {
    expect(draftProblem({ ...draft, ...patch }, new Set(["docs"]))).toEqual(problem);
  });
});

describe("copying an agent's MCP server", () => {
  const source = { agent: "Claude", driver: "claudeAgent", file: "~/.claude.json" };
  const found = {
    name: "Mail",
    transport: {
      type: "http",
      url: "https://mail.example/mcp",
      headers: [
        { name: "X-Key", value: "", sensitive: true },
        { name: "X-Team", value: "${TEAM}", sensitive: false },
      ],
    },
    valuesToEnter: ["X-Key"],
    dropped: [],
    sources: [{ ...source, project: "~/shop", disabled: true }, source] as never,
  } satisfies AgentMcpServer;
  const opened = initialDraft({ kind: "import", name: "mail", server: found }, null);

  it("asks for its values again once the command line is another one", () => {
    const local = {
      ...found,
      version: "v1",
      transport: {
        type: "stdio",
        command: "mail-mcp",
        args: ["--quiet", ""],
        env: [{ name: "MAIL_KEY", value: "", sensitive: true }],
      },
    } satisfies AgentMcpServer;
    const draft = initialDraft({ kind: "import", name: "mail", server: local }, null);
    expect(draftProblem(draft, none)).toBeUndefined();
    expect(secretsLeftBehind(draft)).toBe(false);
    expect(agentMcpServerImport(draft, local)?.from).toMatchObject({ version: "v1" });
    const variable = draft.variables[0]!;
    const [first, ...rest] = draft.args;
    const edited = [
      { ...draft, command: "other-mcp" },
      { ...draft, args: rest },
      { ...draft, args: [{ ...first!, value: "--loud" }, ...rest] },
    ];
    for (const next of edited) {
      expect(secretsLeftBehind(next)).toBe(true);
      expect(draftProblem(next, none)).toEqual({
        field: "variable",
        id: variable.id,
        reason: "value",
      });
      const typed = { ...next, variables: [{ ...variable, value: "typed" }] };
      expect(draftProblem(typed, none)).toBeUndefined();
      expect(draftConfig(typed).transport).toMatchObject({
        env: [{ name: "MAIL_KEY", value: "typed" }],
      });
    }
  });

  it("asks the environment for the values it can't see, under their names in the config", () => {
    expect(draftProblem(opened, none)).toBeUndefined();
    const renamed = {
      ...opened,
      variables: opened.variables.map((variable) =>
        variable.name === "X-Key" ? { ...variable, name: "X-Api-Key" } : variable,
      ),
    };
    expect(agentMcpServerImport(renamed, found)).toEqual({
      from: { name: "Mail", file: "~/.claude.json", project: "~/shop" },
      name: "mail",
      server: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mail.example/mcp",
          headers: [
            {
              name: "X-Api-Key",
              value: "",
              sensitive: true,
              valueRedacted: true,
              storedAs: { server: "mail", variable: "X-Key" },
            },
            { name: "X-Team", value: "${TEAM}", sensitive: false },
          ],
        },
      },
    });
  });

  it("needs the value typed in for another address", () => {
    const moved = { ...opened, url: "https://elsewhere.example/mcp" };
    expect(draftProblem(moved, none)).toMatchObject({ field: "variable", reason: "value" });
    expect(secretsLeftBehind(moved)).toBe(true);
  });

  it("stays off when every agent has it off", () => {
    const off = { ...found, sources: [found.sources[0]] as never };
    expect(agentMcpServerImport(opened, off)?.server.enabled).toBe(false);
  });
});
