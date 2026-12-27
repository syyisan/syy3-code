import {
  type AgentMcpServer,
  type AgentMcpServerImportInput,
  AgentMcpServerImportError,
  type AgentMcpServers,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type McpServerConfig,
  ProjectId,
  ProviderDriverKind,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { configOf, mcpServerConfigs } from "@t3tools/client-runtime/tools-settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";

interface FakeEnvironment {
  readonly settings: ServerSettings;
  readonly projectEdits: boolean;
  /** Absent on an environment that can't copy the agents' servers. */
  readonly agents?: AgentMcpServers | "failed" | "reading";
  readonly policy?: ManagedPolicySummary;
}

const state = vi.hoisted(() => ({
  scope: null as unknown,
  denied: new Set<string>(),
  updateSettings: vi.fn(),
  importServer: vi.fn(),
  reads: 0,
}));
const environmentAtom = Atom.family((_: EnvironmentId) =>
  Atom.make<FakeEnvironment>({ settings: DEFAULT_SERVER_SETTINGS, projectEdits: true }).pipe(
    Atom.keepAlive,
  ),
);

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    !state.denied.has(scope),
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => state.scope) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const settingsValueAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => get(environmentAtom(id)).settings),
  );
  const configValueAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const { projectEdits, policy, agents } = get(environmentAtom(id));
      return {
        environment: {
          capabilities: {
            agentTools: true,
            projectMcpServerEdits: projectEdits,
            ...(agents !== undefined && { agentMcpServerImport: true }),
          },
        },
        managedPolicy: policy,
      };
    }),
  );
  const agentMcpServers = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      state.reads += 1;
      const { agents } = get(environmentAtom(id));
      if (agents === "failed") return AsyncResult.failure(Cause.fail(new Error("No answer.")));
      return agents === undefined || agents === "reading"
        ? AsyncResult.initial(true)
        : AsyncResult.success(agents);
    }),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom,
      configValueAtom,
      agentMcpServers: (target: { readonly environmentId: EnvironmentId }) =>
        agentMcpServers(target.environmentId),
      importAgentMcpServer: "import",
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "import" ? state.importServer : state.updateSettings) as never,
}));

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ToolsSettingsPanel } from "./ToolsSettingsPanel";

const laptop = EnvironmentId.make("tools-laptop");
const remote = EnvironmentId.make("tools-remote");
const projectId = ProjectId.make("tools-project");

const tracker: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "tracker-mcp"],
    env: [{ name: "TRACKER_TOKEN", value: "", sensitive: true, valueRedacted: true }],
  },
};
const mail: McpServerConfig = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mail.example.test/mcp",
    headers: [{ name: "X-Key", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "mine", clientSecret: { value: "", sensitive: true, valueRedacted: true } },
  },
};

/** What an environment stores and sends back: secrets blanked, and an omitted OAuth client kept. */
function stored(previous: McpServerConfig | undefined, config: McpServerConfig): McpServerConfig {
  const { transport } = config;
  const blank = <V extends { readonly sensitive: boolean; readonly name: string }>(value: V) =>
    value.sensitive ? { name: value.name, value: "", sensitive: true, valueRedacted: true } : value;
  if (transport.type === "stdio") {
    return { ...config, transport: { ...transport, env: transport.env.map(blank) } };
  }
  const saved = previous?.transport.type === "http" ? previous.transport : undefined;
  const oauth = transport.oauth ?? (saved?.url === transport.url ? saved.oauth : undefined);
  return {
    ...config,
    transport: { ...transport, headers: transport.headers.map(blank), ...(oauth && { oauth }) },
  };
}

const environment = (id: EnvironmentId) => appAtomRegistry.get(environmentAtom(id));
const setEnvironment = (id: EnvironmentId, patch: Partial<FakeEnvironment>) =>
  appAtomRegistry.set(environmentAtom(id), { ...environment(id), ...patch });
const setServers = (id: EnvironmentId, mcpServers: ServerSettings["mcpServers"]) =>
  setEnvironment(id, { settings: { ...environment(id).settings, mcpServers } });

function saveOnEnvironment({
  environmentId,
  input: { patch },
}: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: ServerSettingsPatch };
}) {
  const before = environment(environmentId).settings;
  const after = applyServerSettingsPatch(before, patch);
  const redact = (id?: ProjectId) =>
    Object.fromEntries(
      Object.entries(mcpServerConfigs(after, id)).map(([name, config]) => [
        name,
        stored(configOf(mcpServerConfigs(before, id), name), config),
      ]),
    );
  const overrides = after.projectSettingsOverrides[projectId];
  const settings: ServerSettings = {
    ...after,
    mcpServers: redact(),
    projectSettingsOverrides:
      overrides === undefined
        ? {}
        : {
            [projectId]: {
              ...overrides,
              mcpServers: { ...overrides.mcpServers, ...redact(projectId) },
            },
          },
  };
  setEnvironment(environmentId, { settings });
  return Promise.resolve({ _tag: "Success", value: settings });
}

function importOnEnvironment({
  environmentId,
  input: { name, server },
}: {
  readonly environmentId: EnvironmentId;
  readonly input: AgentMcpServerImportInput;
}) {
  const { mcpServers } = environment(environmentId).settings;
  setServers(environmentId, {
    ...mcpServers,
    [name]: stored(undefined, server as McpServerConfig),
  });
  return Promise.resolve({ _tag: "Success", value: undefined });
}

const inEnvironment = (environmentId: EnvironmentId) => ({
  environment: { environmentId },
  scope: { kind: "all" },
  configPending: false,
});
const inProject = (environmentId: EnvironmentId) => ({
  environment: { environmentId },
  scope: {
    kind: "project",
    members: [{ environmentId, id: projectId, workspaceRoot: "/home/me/shop" }],
  },
  configPending: false,
});

const panel = () => (
  <AppAtomRegistryProvider>
    <ToolsSettingsPanel />
  </AppAtomRegistryProvider>
);

function renderTools(options: {
  readonly scope?: unknown;
  readonly servers?: ServerSettings["mcpServers"];
  readonly project?: ServerSettings["projectSettingsOverrides"][ProjectId]["mcpServers"];
  readonly projectEdits?: boolean;
  readonly policy?: ManagedPolicySummary;
  readonly denied?: ReadonlyArray<string>;
  readonly agents?: FakeEnvironment["agents"];
}) {
  state.scope = options.scope ?? inEnvironment(laptop);
  state.denied = new Set(options.denied);
  state.updateSettings.mockReset().mockImplementation(saveOnEnvironment);
  state.importServer.mockReset().mockImplementation(importOnEnvironment);
  state.reads = 0;
  appAtomRegistry.set(environmentAtom(laptop), {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: options.servers ?? {},
      projectSettingsOverrides: options.project
        ? { [projectId]: { mcpServers: options.project } }
        : {},
    },
    projectEdits: options.projectEdits ?? true,
    ...(options.policy && { policy: options.policy }),
    ...(options.agents && { agents: options.agents }),
  });
  appAtomRegistry.set(environmentAtom(remote), {
    settings: DEFAULT_SERVER_SETTINGS,
    projectEdits: true,
  });
  return render(panel());
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const field = (name: string) => page.getByRole("textbox", { name, exact: true });
const secret = (name: string) => page.getByLabelText(name, { exact: true });
const dialog = () => page.getByRole("dialog");
const submit = (name: "Save" | "Add server") =>
  dialog().getByRole("button", { name, exact: true }).click();
const patches = () => state.updateSettings.mock.calls.map(([call]) => call);

it("adds a command server, then an HTTP one", async () => {
  await using _screen = await renderTools({});
  await expect.element(page.getByText("No MCP servers")).toBeVisible();
  await button("Add server").click();
  await field("Name").fill("tracker");
  await field("Command").fill("npx");
  await button("Add argument").click();
  await userEvent.keyboard("tracker-mcp");
  await button("Add variable").click();
  await field("Variable name").fill("TRACKER_TOKEN");
  await secret("Value of TRACKER_TOKEN").fill("typed");
  await expect.element(secret("Value of TRACKER_TOKEN")).toHaveAttribute("type", "password");
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();

  await button("Add server").click();
  await field("Name").fill("docs");
  await button("URL").click();
  await field("URL").fill("https://docs.example.test/mcp");
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(page.getByRole("switch", { name: "docs" })).toBeChecked();
  await expect.element(page.getByRole("switch", { name: "tracker" })).toBeChecked();

  expect(patches()).toEqual([
    {
      environmentId: laptop,
      input: {
        patch: {
          mcpServers: {
            tracker: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "npx",
                args: ["tracker-mcp"],
                env: [{ name: "TRACKER_TOKEN", value: "typed", sensitive: true }],
              },
            },
          },
        },
      },
    },
    {
      environmentId: laptop,
      input: {
        patch: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "http", url: "https://docs.example.test/mcp", headers: [] },
            },
          },
        },
      },
    },
  ]);
});

it("keeps an untouched secret and the OAuth client through an edit and a switch", async () => {
  await using _screen = await renderTools({ servers: { mail } });
  await button("Edit mail").click();
  await expect.element(secret("Value of header X-Key")).toHaveValue("");
  await expect
    .element(secret("Value of header X-Key"))
    .toHaveAttribute("placeholder", "Saved. Type to replace it.");
  await expect.element(dialog().getByText(/sign in|oauth|startup/i)).not.toBeInTheDocument();
  await button("Add header").click();
  await dialog().getByRole("textbox", { name: "Header name" }).last().fill("X-Team");
  await secret("Value of header X-Team").fill("shop");
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  await page.getByRole("switch", { name: "mail" }).click();
  await expect.element(page.getByRole("switch", { name: "mail" })).not.toBeChecked();

  await vi.waitFor(() => expect(patches()).toHaveLength(2));
  for (const { input } of patches()) {
    const { transport } = input.patch.mcpServers.mail;
    expect(transport).not.toHaveProperty("oauth");
    expect(transport.headers[0]).toEqual({
      name: "X-Key",
      value: "",
      sensitive: true,
      valueRedacted: true,
    });
  }
  expect(environment(laptop).settings.mcpServers.mail).toMatchObject({
    enabled: false,
    transport: { oauth: { clientId: "mine" } },
  });
});

it("asks for the secrets again when the address moves to another site", async () => {
  await using _screen = await renderTools({ servers: { mail } });
  await button("Edit mail").click();
  await field("URL").fill("https://elsewhere.example.test/mcp");
  await expect.element(page.getByText(/Saved secrets stay with the old address/)).toBeVisible();
  await expect.element(page.getByText(/removes the OAuth client/)).toBeVisible();
  await submit("Save");
  await expect.element(page.getByText("Enter a value, or remove it.")).toBeVisible();
  await expect.element(secret("Value of header X-Key")).toHaveFocus();
  expect(patches()).toEqual([]);

  await secret("Value of header X-Key").fill("new key");
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches()[0].input.patch.mcpServers.mail.transport).toEqual({
    type: "http",
    url: "https://elsewhere.example.test/mcp",
    headers: [{ name: "X-Key", value: "new key", sensitive: true }],
  });
});

it("refuses a name that is taken, without touching that server", async () => {
  await using _screen = await renderTools({ servers: { tracker } });
  await button("Add server").click();
  await field("Name").fill("tracker");
  await field("Command").fill("other");
  await submit("Add server");
  await expect.element(page.getByText("There is already a server with this name.")).toBeVisible();
  await expect.element(field("Name")).toHaveFocus();
  expect(patches()).toEqual([]);
});

it("does not bring back a server removed while its form is open", async () => {
  await using _screen = await renderTools({ servers: { tracker } });
  await button("Edit tracker").click();
  await act(() => setServers(laptop, {}));
  await expect.element(page.getByText("This MCP server no longer exists.")).toBeVisible();
  // A server added under the name since then isn't the one this form opened, even if it looks alike.
  await act(() => setServers(laptop, { tracker }));
  await expect.element(dialog().getByRole("button", { name: "Save" })).toBeDisabled();
  await field("Command").click();
  await userEvent.keyboard("{Enter}");
  expect(patches()).toEqual([]);
});

it("does not overwrite a change made elsewhere while its form is open", async () => {
  await using _screen = await renderTools({ servers: { mail } });
  await button("Edit mail").click();
  await act(() =>
    setServers(laptop, {
      mail: { ...mail, transport: { type: "http", url: "https://new.example.test", headers: [] } },
    }),
  );
  await expect.element(page.getByText(/was changed elsewhere/)).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Save" })).toBeDisabled();
});

it("removes a server after asking", async () => {
  await using _screen = await renderTools({ servers: { tracker } });
  await button("Remove tracker").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect.element(page.getByText("No MCP servers")).toBeVisible();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await expect.element(button("Add server")).toHaveFocus();
  expect(patches()).toEqual([
    { environmentId: laptop, input: { patch: { mcpServers: { tracker: null } } } },
  ]);
});

it("changes a project's servers one at a time and only switches the environment's", async () => {
  await using _screen = await renderTools({
    scope: inProject(laptop),
    servers: { mail },
    project: { tracker },
  });
  await expect.element(page.getByRole("list", { name: "Only in this project" })).toBeVisible();
  await expect.element(button("Edit mail")).not.toBeInTheDocument();
  await page.getByRole("switch", { name: "mail" }).click();
  await expect.element(page.getByRole("switch", { name: "mail" })).not.toBeChecked();
  await page.getByRole("switch", { name: "mail" }).click();
  await expect.element(page.getByRole("switch", { name: "mail" })).toBeChecked();

  await button("Add server").click();
  await field("Name").fill("docs");
  await field("Command").fill("docs-mcp");
  await submit("Add server");
  await expect.element(button("Edit docs")).toBeVisible();
  await button("Remove tracker").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect.element(button("Edit tracker")).not.toBeInTheDocument();

  const docs = {
    enabled: true,
    transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
  };
  expect(patches().map(({ input }) => input.patch)).toEqual([
    { setProjectMcpServer: { projectId, name: "mail", server: { enabled: false } } },
    { removeProjectMcpServer: { projectId, name: "mail" } },
    { setProjectMcpServer: { projectId, name: "docs", server: docs } },
    { removeProjectMcpServer: { projectId, name: "tracker" } },
  ]);
  expect(environment(laptop).settings.mcpServers).toEqual({ mail });
});

it("says so when an older environment can't change a project's servers", async () => {
  await using _screen = await renderTools({
    scope: inProject(laptop),
    servers: { mail },
    projectEdits: false,
  });
  await expect.element(page.getByText(/does not support this setting/)).toBeVisible();
  await expect.element(button("Add server")).toBeDisabled();
  await expect.element(page.getByRole("switch", { name: "mail" })).toBeDisabled();
});

it("keeps the form open when the environment drops the change", async () => {
  await using _screen = await renderTools({ scope: inProject(laptop) });
  state.updateSettings.mockImplementation(() =>
    Promise.resolve({ _tag: "Success", value: environment(laptop).settings }),
  );
  await button("Add server").click();
  await field("Name").fill("tracker");
  await field("Command").fill("npx");
  await submit("Add server");
  await expect.element(dialog().getByText(/does not support this setting/)).toBeVisible();
  await expect.element(field("Command")).toHaveValue("npx");
});

it.each([AuthProvidersManageScope, AuthSettingsWriteScope])(
  "explains why a connection without %s can't edit",
  async (scope) => {
    await using _screen = await renderTools({ servers: { tracker }, denied: [scope] });
    await expect.element(page.getByText(/can only view these servers/)).toBeVisible();
    for (const name of ["Add server", "Edit tracker", "Remove tracker"]) {
      await expect.element(button(name)).toBeDisabled();
    }
    await expect.element(page.getByRole("switch", { name: "tracker" })).toBeDisabled();
  },
);

it("locks only the server an administrator manages", async () => {
  await using _screen = await renderTools({
    servers: { tracker, mail },
    policy: { organization: "Example Org", lockedSettings: ["mcpServers.mail"] },
  });
  await expect.element(page.getByText("Managed by Example Org.")).toBeVisible();
  await expect.element(button("Edit mail")).toBeDisabled();
  await expect.element(button("Edit tracker")).toBeEnabled();
});

it("closes the form on a switch of environments instead of saving to the other one", async () => {
  await using screen = await renderTools({ servers: { tracker } });
  await button("Edit tracker").click();
  await field("Command").fill("bunx");
  state.scope = inEnvironment(remote);
  await screen.rerender(panel());
  await expect.element(dialog()).not.toBeInTheDocument();
  await button("Add server").click();
  await field("Name").fill("tracker");
  await field("Command").fill("remote-mcp");
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches().map(({ environmentId }) => environmentId)).toEqual([remote]);
  expect(environment(laptop).settings.mcpServers).toEqual({ tracker });
});

it("works with the keyboard alone", async () => {
  await using _screen = await renderTools({});
  await userEvent.tab();
  await expect.element(button("Add server")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(field("Name")).toHaveFocus();
  await userEvent.keyboard("tracker{Tab}{ArrowRight}{Enter}{Tab}https://t.example.test{Enter}");
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(button("Add server")).toHaveFocus();
  await userEvent.keyboard("{Tab}{Tab}{Tab}{Space}");
  await expect.element(page.getByRole("switch", { name: "tracker" })).not.toBeChecked();
  expect(environment(laptop).settings.mcpServers.tracker).toEqual({
    enabled: false,
    transport: { type: "http", url: "https://t.example.test", headers: [] },
  });
});

const source = (driver: string, agent: string, file: string) => ({
  agent,
  driver: ProviderDriverKind.make(driver),
  file,
});
const inClaude = source("claudeAgent", "Claude", "~/.claude.json");
const inCodex = source("codex", "Codex", "~/.codex/config.toml");
const notes: AgentMcpServer = {
  name: "Notes",
  transport: {
    type: "http",
    url: "https://notes.example.test/mcp?key=${NOTES_KEY}",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM}", sensitive: false },
    ],
  },
  valuesToEnter: ["Authorization"],
  dropped: ["timeout"],
  keysToSet: ["NOTES_KEY"],
  referencesToCheck: ["${TEAM}"],
  sources: [{ ...inClaude, project: "~/work/shop" }, inCodex],
};
const files: AgentMcpServer = {
  name: "files",
  transport: { type: "stdio", command: "npx", args: ["-y", "files-mcp", "/srv/files"], env: [] },
  valuesToEnter: [],
  dropped: [],
  sources: [inCodex],
};
const legacy: AgentMcpServer = {
  name: "legacy",
  unsupported: "sse",
  valuesToEnter: [],
  dropped: [],
  sources: [inClaude],
};
const found = { servers: [legacy, files, notes] } satisfies AgentMcpServers;
const agentList = () => page.getByRole("list", { name: "Found in your agents" });

it("copies an agent's server without ever holding its written values", async () => {
  await using _screen = await renderTools({ agents: found, servers: { notes: mail } });
  await button("Add Notes to syy3code").click();
  // Its own name is taken by another server, which the copy must not replace.
  await expect.element(field("Name")).toHaveValue("notes-2");
  await expect
    .element(secret("Value of header Authorization"))
    .toHaveAttribute("placeholder", "Copied when you add it");
  for (const text of ["NOTES_KEY", "${TEAM}", "timeout"]) {
    await expect.element(dialog().getByText(text, { exact: true })).toBeVisible();
  }
  await field("Name").fill("notes");
  await submit("Add server");
  await expect.element(page.getByText("There is already a server with this name.")).toBeVisible();
  await field("Name").fill("notes-2");
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();

  expect(state.importServer.mock.calls).toEqual([
    [
      {
        environmentId: laptop,
        input: {
          from: { name: "Notes", file: "~/.claude.json", project: "~/work/shop" },
          name: "notes-2",
          server: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://notes.example.test/mcp?key=${NOTES_KEY}",
              headers: [
                { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
                { name: "X-Team", value: "${TEAM}", sensitive: false },
              ],
            },
          },
        },
      },
    ],
  ]);
  expect(patches()).toEqual([]);
  await expect.element(button("Add Notes to syy3code")).not.toBeInTheDocument();
  await expect.element(agentList().getByText("Added")).toBeVisible();
  // The button that opened the form is gone.
  await expect.poll(() => agentList().element().contains(document.activeElement)).toBe(true);
});

it("keeps the form open and reads the configs again when one changed", async () => {
  await using _screen = await renderTools({ agents: found });
  state.importServer.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new AgentMcpServerImportError({ reason: "changed" }))),
  );
  await button("Add files to syy3code").click();
  const reads = state.reads;
  await submit("Add server");
  await expect.element(page.getByText(/The agent's config has changed/)).toBeVisible();
  await expect.poll(() => state.reads).toBeGreaterThan(reads);
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(button("Add files to syy3code")).toHaveFocus();
});

it("lists one agent's servers, and says which configs it couldn't read", async () => {
  await using _screen = await renderTools({
    agents: {
      ...found,
      unread: [{ ...source("cursor", "Cursor", "~/.cursor/mcp.json"), reason: "invalid" }],
    },
  });
  await expect.element(page.getByText(/~\/.cursor\/mcp.json has a mistake in it/)).toBeVisible();
  await expect.element(agentList().getByText("Unsupported")).toBeVisible();
  await page.getByRole("combobox", { name: "Show servers from" }).click();
  await page.getByRole("option", { name: "Codex" }).click();
  await expect.element(agentList().getByText("legacy")).not.toBeInTheDocument();
  await expect.element(button("Add files to syy3code")).toBeVisible();
});

it("retries a list it couldn't get", async () => {
  await using _screen = await renderTools({ agents: "failed" });
  await expect.element(page.getByText("No answer.")).toBeVisible();
  await act(() => setEnvironment(laptop, { agents: { servers: [] } }));
  await expect.element(page.getByText("No MCP servers found")).toBeVisible();
});

it.each([
  ["an environment that can't copy them", {}],
  [
    "a connection that can't manage providers",
    { agents: found, denied: [AuthProvidersManageScope] },
  ],
  ["a project", { agents: found, scope: inProject(laptop) }],
])("never asks for the agents' servers for %s", async (_, options) => {
  await using _screen = await renderTools({ servers: { tracker }, ...options });
  await button("Add server").click({ force: true });
  await expect.element(page.getByText("Found in your agents")).not.toBeInTheDocument();
  expect(state.reads).toBe(0);
});

it("shows the agents' servers but adds none without permission to change settings", async () => {
  await using _screen = await renderTools({ agents: found, denied: [AuthSettingsWriteScope] });
  await expect.element(button("Add files to syy3code")).toBeDisabled();
});
