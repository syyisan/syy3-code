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
  type McpGatewayServer,
  type McpGatewayServersInput,
  mcpServerTransportSummary,
  type McpServerConfig,
  ProjectId,
  ProviderDriverKind,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { mcpServerConfigs } from "@t3tools/client-runtime/tools-settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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
  /** The environment can start agents without their own servers. */
  readonly agentSwitches?: boolean;
  readonly policy?: ManagedPolicySummary;
  /** What each server's sign-in is; one left out needs none. An older environment lists nothing. */
  readonly signIns?: SignIns | "older" | "failed";
  /** Icons by server name; an environment without them can't look for any. */
  readonly icons?: Readonly<Record<string, string>>;
  /** The environment ignores the project it is asked about, as one without project servers does. */
  readonly ignoresProject?: boolean;
  /** The environment can start command servers on first use. */
  readonly startup?: boolean;
}
type SignIns = Readonly<Record<string, Partial<McpGatewayServer>>>;

const state = vi.hoisted(() => ({
  scope: null as unknown,
  denied: new Set<string>(),
  updateSettings: vi.fn(),
  importServer: vi.fn(),
  signIn: vi.fn<(value: unknown) => Effect.Effect<unknown>>(),
  signOut: vi.fn(),
  reads: 0,
  /** What another window did to the sign-ins, which this one learns only by asking again. */
  elsewhere: undefined as Readonly<Record<string, Partial<McpGatewayServer>>> | undefined,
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
      const { projectEdits, policy, agents, agentSwitches, signIns, icons, startup } = get(
        environmentAtom(id),
      );
      return {
        environment: {
          capabilities: {
            agentTools: true,
            projectMcpServerEdits: projectEdits,
            ...(signIns !== "older" && { mcpGatewaySignIn: true }),
            ...(startup && { mcpServerStartup: true }),
            ...(icons && { mcpServerIcons: true }),
            ...(agents !== undefined && { agentMcpServerImport: true }),
            ...(agentSwitches && { agentMcpServerUpdates: true }),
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
  const mcpGatewayServers = Atom.family((key: string) =>
    Atom.make((get) => {
      const [id, asked] = JSON.parse(key) as [EnvironmentId, ProjectId | null];
      const current = get(environmentAtom(id));
      const { settings, ignoresProject } = current;
      const signIns = state.elsewhere ?? current.signIns ?? {};
      if (signIns === "failed") return AsyncResult.failure(Cause.fail(new Error("No answer.")));
      const ofProject = ignoresProject ? undefined : (asked ?? undefined);
      const servers = Object.entries(mcpServerConfigs(settings, ofProject)).map(
        ([name, { transport }]): McpGatewayServer => ({
          name,
          summary: mcpServerTransportSummary(transport),
          signIn: "no-sign-in",
          ...(signIns === "older" ? {} : signIns[name]),
        }),
      );
      return AsyncResult.success({
        enabled: true,
        servers,
        ...(ofProject && { projectId: ofProject }),
      });
    }),
  );
  const mcpServerIcons = Atom.family((key: string) =>
    Atom.make((get) => {
      const [id, asked] = JSON.parse(key) as [EnvironmentId, ProjectId | null];
      const { settings, icons = {} } = get(environmentAtom(id));
      const servers = { ...settings.mcpServers, ...mcpServerConfigs(settings, asked ?? undefined) };
      return AsyncResult.success({
        icons: Object.fromEntries(Object.entries(icons).filter(([name]) => name in servers)),
      });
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
      mcpGatewayServers: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: McpGatewayServersInput;
      }) =>
        mcpGatewayServers(JSON.stringify([target.environmentId, target.input.projectId ?? null])),
      mcpServerIcons: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: McpGatewayServersInput;
      }) => mcpServerIcons(JSON.stringify([target.environmentId, target.input.projectId ?? null])),
      mcpGatewaySignInStart: {
        label: "sign-in",
        permissionAtom: () => Atom.make(() => !state.denied.has(AuthProvidersManageScope)),
        run: (_: unknown, value: unknown) => Effect.suspend(() => state.signIn(value)),
      },
      mcpGatewaySignOut: "sign-out",
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "import"
      ? state.importServer
      : command === "sign-out"
        ? state.signOut
        : state.updateSettings) as never,
}));

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { closeMcpSignIn } from "../mcp/mcpSignInFlow";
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

/** What an environment sends back of what it stores: secrets blanked. */
function redacted(config: McpServerConfig): McpServerConfig {
  const { transport } = config;
  const blank = <V extends { readonly sensitive: boolean; readonly name: string }>(value: V) =>
    value.sensitive ? { name: value.name, value: "", sensitive: true, valueRedacted: true } : value;
  if (transport.type === "stdio") {
    return { ...config, transport: { ...transport, env: transport.env.map(blank) } };
  }
  const { oauth, ...http } = transport;
  const clientSecret = { value: "", sensitive: true, valueRedacted: true };
  return {
    ...config,
    transport: {
      ...http,
      headers: http.headers.map(blank),
      ...(oauth && { oauth: { ...oauth, ...(oauth.clientSecret && { clientSecret }) } }),
    },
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
      Object.entries(mcpServerConfigs(after, id)).map(([name, config]) => [name, redacted(config)]),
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
    [name]: redacted(server as McpServerConfig),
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
  readonly agentSwitches?: boolean;
  readonly turnedOff?: ReadonlyArray<string>;
  readonly signIns?: FakeEnvironment["signIns"];
  readonly dismissed?: ReadonlyArray<string>;
  readonly icons?: FakeEnvironment["icons"];
  readonly ignoresProject?: boolean;
  readonly startup?: boolean;
}) {
  state.scope = options.scope ?? inEnvironment(laptop);
  state.denied = new Set(options.denied);
  state.updateSettings.mockReset().mockImplementation(saveOnEnvironment);
  state.importServer.mockReset().mockImplementation(importOnEnvironment);
  state.signIn.mockReset().mockReturnValue(Effect.never);
  state.signOut.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  closeMcpSignIn();
  state.reads = 0;
  state.elsewhere = undefined;
  appAtomRegistry.set(environmentAtom(laptop), {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: options.servers ?? {},
      disabledAgentMcpServers: options.turnedOff ?? [],
      dismissedMcpSignIns: options.dismissed ?? [],
      projectSettingsOverrides: options.project
        ? { [projectId]: { mcpServers: options.project } }
        : {},
    },
    projectEdits: options.projectEdits ?? true,
    ...(options.policy && { policy: options.policy }),
    ...(options.agents && { agents: options.agents }),
    ...(options.agentSwitches && { agentSwitches: true }),
    ...(options.signIns && { signIns: options.signIns }),
    ...(options.icons && { icons: options.icons }),
    ...(options.ignoresProject && { ignoresProject: true }),
    ...(options.startup && { startup: true }),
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

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const iconsInRows = () =>
  page
    .getByRole("listitem")
    .elements()
    .map((row) => {
      const icon = row.querySelector("img, svg.lucide-globe, svg.lucide-terminal");
      return icon instanceof HTMLImageElement ? icon.src : (icon?.getAttribute("class") ?? null);
    });

it("shows the icons it finds, and no icon column until there is one", async () => {
  await using screen = await renderTools({ servers: { mail, tracker }, icons: {} });
  await expect.element(page.getByRole("switch", { name: "mail" })).toBeVisible();
  expect(iconsInRows()).toEqual([null, null]);

  await act(async () => setEnvironment(laptop, { icons: { mail: PIXEL } }));
  await vi.waitFor(() =>
    expect(iconsInRows()).toEqual([PIXEL, expect.stringContaining("lucide-terminal")]),
  );
  const [first, second] = [...screen.container.querySelectorAll("li")].map(
    (row) => row.querySelector<HTMLElement>("[dir=ltr]")!.getBoundingClientRect().left,
  );
  expect(first).toBe(second);

  // An image the browser can't read.
  await act(async () => setEnvironment(laptop, { icons: { mail: "data:image/png;base64,AAAA" } }));
  await vi.waitFor(() =>
    expect(iconsInRows()).toEqual([
      expect.stringContaining("lucide-globe"),
      expect.stringContaining("lucide-terminal"),
    ]),
  );
});

it("shows a project's own icon beside those of the environment's servers", async () => {
  const other = {
    ...mail,
    transport: { ...mail.transport, url: "https://other.example.test/mcp" },
  };
  await using _screen = await renderTools({
    scope: inProject(laptop),
    servers: { mail },
    project: { shop: other as McpServerConfig },
    icons: { shop: PIXEL },
  });
  await vi.waitFor(() =>
    expect(iconsInRows()).toEqual([PIXEL, expect.stringContaining("lucide-globe")]),
  );
});

it("keeps an untouched secret and the OAuth client through an edit and a switch", async () => {
  await using _screen = await renderTools({ servers: { mail } });
  await button("Edit mail").click();
  await expect.element(secret("Value of header X-Key")).toHaveValue("");
  await expect
    .element(secret("Value of header X-Key"))
    .toHaveAttribute("placeholder", "Saved. Type to replace it.");
  await expect.element(field("Client ID")).toHaveValue("mine");
  await expect.element(secret("Client secret")).toHaveValue("");
  await expect
    .element(secret("Client secret"))
    .toHaveAttribute("placeholder", "Saved. Type to replace it.");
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
    expect(transport.headers[0]).toEqual({
      name: "X-Key",
      value: "",
      sensitive: true,
      valueRedacted: true,
    });
  }
  expect(patches()[0].input.patch.mcpServers.mail.transport.oauth).toEqual({
    clientId: "mine",
    clientSecret: { value: "", sensitive: true, valueRedacted: true },
  });
  // A switch leaves the client out, so it never carries an old one back.
  expect(patches()[1].input.patch.mcpServers.mail.transport).not.toHaveProperty("oauth");
  expect(environment(laptop).settings.mcpServers.mail).toMatchObject({
    enabled: false,
    transport: { oauth: { clientId: "mine" } },
  });
  expect(state.signOut).not.toHaveBeenCalled();
});

it("chooses which command servers start with every session", async () => {
  const startup = () => page.getByRole("switch", { name: "Start with every session" });
  await using _screen = await renderTools({ servers: { tracker, mail }, startup: true });
  await button("Edit mail").click();
  await expect.element(field("URL")).toBeVisible();
  await expect.element(startup()).not.toBeInTheDocument();
  await button("Cancel").click();
  for (const eager of [true, false]) {
    await button("Edit tracker").click();
    await expect.element(startup()).toHaveAttribute("aria-checked", String(!eager));
    await startup().click();
    await submit("Save");
    await expect.element(dialog()).not.toBeInTheDocument();
  }
  await button("Edit tracker").click();
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches().map(({ input }) => input.patch)).toEqual([
    { mcpServers: { tracker }, setMcpServerEager: { name: "tracker", eager: true } },
    { mcpServers: { tracker }, setMcpServerEager: { name: "tracker", eager: false } },
    { mcpServers: { tracker } },
  ]);
});

it("saves a project's own startup choice with its server", async () => {
  await using _screen = await renderTools({ scope: inProject(laptop), startup: true });
  await button("Add server").click();
  await field("Name").fill("files");
  await field("Command").fill("files-mcp");
  await page.getByRole("switch", { name: "Start with every session" }).click();
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches()[0]?.input.patch).toMatchObject({
    setProjectMcpServer: { name: "files", server: { eager: true } },
  });
});

it("locks the startup choice a policy decides, and still saves the rest", async () => {
  await using _screen = await renderTools({
    servers: { tracker },
    startup: true,
    policy: { organization: "Example Org", lockedSettings: [], limits: { mcpGateway: false } },
  });
  await button("Edit tracker").click();
  const startup = page.getByRole("switch", { name: "Start with every session" });
  await expect.element(startup).toBeDisabled();
  await expect.element(startup).toBeChecked();
  await field("Command").fill("bunx");
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches()[0]?.input.patch).not.toHaveProperty("setMcpServerEager");
});

it("asks for the secrets again when the address moves to another site", async () => {
  await using _screen = await renderTools({ servers: { mail } });
  await button("Edit mail").click();
  await field("URL").fill("https://elsewhere.example.test/mcp");
  await expect.element(page.getByText(/Saved secrets stay with the old address/)).toBeVisible();
  await submit("Save");
  await expect.element(page.getByText("Enter a value, or remove it.")).toBeVisible();
  await expect.element(secret("Value of header X-Key")).toHaveFocus();
  expect(patches()).toEqual([]);

  await secret("Value of header X-Key").fill("new key");
  await submit("Save");
  await expect.element(secret("Client secret")).toHaveFocus();
  expect(state.signOut).not.toHaveBeenCalled();
  await secret("Client secret").fill("new secret");
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  // The environment forgets the old address's sign-in once this is saved.
  expect(state.signOut).not.toHaveBeenCalled();
  expect(patches()[0].input.patch.mcpServers.mail.transport).toEqual({
    type: "http",
    url: "https://elsewhere.example.test/mcp",
    headers: [{ name: "X-Key", value: "new key", sensitive: true }],
    oauth: { clientId: "mine", clientSecret: { value: "new secret", sensitive: true } },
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

const http = (host: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url: `https://${host}.example.test/mcp`, headers: [] },
  ...extra,
});
const rowOf = (name: string) =>
  page.getByRole("listitem").filter({ has: page.getByRole("switch", { name, exact: true }) });

it("says in words how each server is signed in, and offers what helps", async () => {
  await using _screen = await renderTools({
    servers: {
      tracker,
      mail,
      docs: http("docs"),
      open: http("open"),
      done: http("done"),
      lost: http("lost"),
      private: http("private"),
      plain: http("plain"),
      off: http("off", { enabled: false }),
    },
    signIns: {
      docs: { signIn: "signed-out" },
      done: { signIn: "signed-in" },
      lost: { signIn: "unreachable" },
      private: { signIn: "unreachable", unreachableReason: "untrusted-certificate" },
      plain: { signIn: "no-sign-in", unavailable: "insecure-address" },
      off: { signIn: "signed-in", unavailable: "turned-off" },
    },
  });
  for (const [name, status, action] of [
    ["tracker", "Runs on this environment", null],
    ["mail", "Uses its headers", null],
    ["docs", "Needs a sign-in", "Sign in to docs"],
    ["open", "Needs no sign-in", null],
    ["done", "Signed in", "Sign out of done"],
    ["lost", "No answer", "Check lost again"],
    ["private", "Untrusted certificate", "Check private again"],
    ["plain", "Can't sign in", null],
    ["off", "Signed in", "Sign out of off"],
  ] as const) {
    await expect.element(rowOf(name).getByText(status, { exact: true })).toBeVisible();
    const actions = rowOf(name).getByRole("button", { name: /^(Sign|Check)/ });
    await (action === null
      ? expect.element(actions).not.toBeInTheDocument()
      : expect.element(actions).toHaveAccessibleName(action));
  }
  await expect.element(rowOf("private").getByText(/NODE_EXTRA_CA_CERTS/)).toBeVisible();
});

it("says how to use a sign-in with an address that has a variable", async () => {
  const url = "${DOCS_URL:-https://docs.example.test}/mcp";
  await using _screen = await renderTools({
    servers: { docs: http("docs", { transport: { type: "http", url, headers: [] } }) },
    signIns: { docs: { signIn: "no-sign-in", unavailable: "insecure-address" } },
  });
  const advice = "To use a sign-in, write the URL without variables.";
  await expect.element(rowOf("docs").getByText("Can't sign in", { exact: true })).toBeVisible();
  await expect.element(rowOf("docs").getByText(advice)).toBeVisible();
  await button("Edit docs").click();
  await expect.element(dialog().getByText(advice)).toBeVisible();
  await field("URL").fill("https://docs.example.test/mcp");
  await expect.element(dialog().getByText(advice)).not.toBeInTheDocument();
});

it("signs in to the server's own address, and out", async () => {
  await using _screen = await renderTools({
    servers: { docs: http("docs"), done: http("done") },
    signIns: { docs: { signIn: "signed-out" }, done: { signIn: "signed-in" } },
  });
  await button("Sign in to docs").click();
  expect(state.signIn.mock.calls).toEqual([[{ environmentId: laptop, input: { server: "docs" } }]]);
  await button("Sign out of done").click();
  expect(state.signOut.mock.calls).toEqual([
    [{ environmentId: laptop, input: { server: "done" } }],
  ]);
});

it("says which servers threads don't ask about, and asks again", async () => {
  const options = {
    servers: { docs: http("docs"), other: http("other") },
    signIns: { docs: { signIn: "signed-out" }, other: { signIn: "signed-out" } },
    dismissed: ["docs", "agents-own"],
  } as const;
  {
    await using _screen = await renderTools({ ...options, denied: [AuthSettingsWriteScope] });
    await expect.element(rowOf("docs").getByText(/Threads don't ask/)).toBeVisible();
    await expect.element(button("Ask to sign in to docs again")).not.toBeInTheDocument();
  }
  await using _screen = await renderTools(options);
  await expect.element(rowOf("other").getByText(/Threads don't ask/)).not.toBeInTheDocument();
  await button("Ask to sign in to docs again").click();
  await expect.element(page.getByText(/Threads don't ask/)).not.toBeInTheDocument();
  expect(patches()).toEqual([
    { environmentId: laptop, input: { patch: { dismissedMcpSignIns: ["agents-own"] } } },
  ]);
});

it("asks for the sign-ins again when the user comes back to the window", async () => {
  await using _screen = await renderTools({
    servers: { docs: http("docs") },
    signIns: { docs: { signIn: "signed-in" } },
  });
  await expect.element(button("Sign out of docs")).toBeVisible();
  // Signed out in another window: nothing here hears of it.
  state.elsewhere = { docs: { signIn: "signed-out" } };
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Sign in to docs")).toBeVisible();
});

it("signs in to a project's own server, and leaves the environment's to its own page", async () => {
  await using _screen = await renderTools({
    scope: inProject(laptop),
    servers: { docs: http("docs") },
    project: { shop: http("shop") },
    signIns: { docs: { signIn: "signed-out" }, shop: { signIn: "signed-out" } },
  });
  await expect.element(rowOf("docs").getByText("Needs a sign-in")).toBeVisible();
  await expect.element(button("Sign in to docs")).not.toBeInTheDocument();
  await button("Sign in to shop").click();
  expect(state.signIn.mock.calls).toEqual([
    [{ environmentId: laptop, input: { server: "shop", projectId } }],
  ]);
});

it("offers no sign-in from an answer about another project", async () => {
  await using _screen = await renderTools({
    scope: inProject(laptop),
    servers: { shop: http("shop") },
    project: { shop: http("shop") },
    signIns: { shop: { signIn: "signed-out" } },
    ignoresProject: true,
  });
  await expect.element(rowOf("shop").getByText(/Checking the sign-in/)).toBeVisible();
  await expect.element(button("Sign in to shop")).not.toBeInTheDocument();
});

it.each([
  ["an older environment", { signIns: "older" }, /To sign in to servers from here, update/, null],
  [
    "a policy",
    {
      signIns: {
        docs: { signIn: "no-sign-in", unavailable: "labs-off" },
        done: { signIn: "signed-in", unavailable: "labs-off" },
      },
      policy: { organization: "Example Org", lockedSettings: [], limits: { mcpGateway: false } },
    },
    /Example Org's policy does not let .* sign in to MCP servers/,
    "Sign out of done",
  ],
  [
    "a connection that can't manage providers",
    {
      signIns: { docs: { signIn: "signed-out" }, done: { signIn: "signed-in" } },
      denied: [AuthProvidersManageScope],
    },
    /can only view these servers/,
    null,
  ],
] as const)(
  "leaves no dead sign-in button under %s, and says why",
  async (_, options, why, out) => {
    await using _screen = await renderTools({
      servers: { docs: http("docs"), done: http("done") },
      ...(options as object),
    });
    await expect.element(page.getByText(why)).toBeVisible();
    await expect.element(button("Sign in to docs")).not.toBeInTheDocument();
    await (out === null
      ? expect.element(button("Sign out of done")).not.toBeInTheDocument()
      : expect.element(button(out)).toBeEnabled());
  },
);

it("checks the sign-ins again after a failure", async () => {
  await using _screen = await renderTools({ servers: { docs: http("docs") }, signIns: "failed" });
  await expect.element(page.getByRole("alert")).toMatchTextContent(/Could not check the sign-ins/);
  await act(() => setEnvironment(laptop, { signIns: { docs: { signIn: "signed-out" } } }));
  await expect.element(button("Sign in to docs")).toBeVisible();
});

it("leaves the sign-in alone when a server can't be removed", async () => {
  await using _screen = await renderTools({
    scope: inProject(laptop),
    project: { shop: http("shop") },
    signIns: { shop: { signIn: "signed-in" } },
  });
  const confirm = () =>
    page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
  state.updateSettings.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Disk is full."))),
  );
  await button("Remove shop").click();
  await confirm();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await expect.element(button("Sign out of shop")).toBeEnabled();

  await button("Remove shop").click();
  await confirm();
  await expect.element(button("Remove shop")).not.toBeInTheDocument();
  expect(state.signOut).not.toHaveBeenCalled();
});

it("takes the user's own OAuth client, and drops it again", async () => {
  await using _screen = await renderTools({ servers: { docs: http("docs") } });
  await button("Edit docs").click();
  await expect.element(field("Client ID")).not.toBeInTheDocument();
  await button("Your own").click();
  await submit("Save");
  await expect.element(field("Client ID")).toHaveFocus();
  await field("Client ID").fill("my-app");
  await secret("Client secret").fill("typed");
  await expect.element(secret("Client secret")).toHaveAttribute("type", "password");
  await field("Issuer (optional)").fill("https://login.example.test");
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches()[0].input.patch.mcpServers.docs.transport.oauth).toEqual({
    clientId: "my-app",
    clientSecret: { value: "typed", sensitive: true },
    issuer: "https://login.example.test",
  });

  await button("Edit docs").click();
  await expect.element(secret("Client secret")).toHaveValue("");
  await button("Automatic").click();
  await submit("Save");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(patches()[1].input.patch.mcpServers.docs.transport.oauth).toBeNull();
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
  await expect.element(field("URL")).toHaveAccessibleDescription(/Check that no key or token/);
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

it("copies a command as it is listed, and asks for its values again for another one", async () => {
  const local = {
    ...files,
    version: "v1",
    transport: {
      ...files.transport,
      env: [{ name: "FILES_KEY", value: "", sensitive: true }],
    },
  } as AgentMcpServer;
  await using _screen = await renderTools({ agents: { servers: [local] } });
  await button("Add files to syy3code").click();
  await expect.element(page.getByText(/The command and its arguments stay readable/)).toBeVisible();
  await field("Argument 3").fill("/srv/other");
  await expect.element(page.getByText(/stay with its own command/)).toBeVisible();
  await submit("Add server");
  await expect.element(secret("Value of FILES_KEY")).toHaveFocus();
  expect(state.importServer).not.toHaveBeenCalled();
  await field("Argument 3").fill("/srv/files");
  await submit("Add server");
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(state.importServer.mock.calls[0]?.[0].input.from).toEqual({
    name: "files",
    file: "~/.codex/config.toml",
    version: "v1",
  });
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

const agentSwitch = (name: string) =>
  agentList().getByRole("switch", { name: `Use ${name} in syy3code`, exact: true });

it("switches an agent's own server off and on, only where the agent can go without it", async () => {
  const inCursor = source("cursor", "Cursor", "~/.cursor/mcp.json");
  await using _screen = await renderTools({
    agents: {
      servers: [
        { ...files, sources: [inCodex, inCursor] },
        { ...files, name: "cursor-only", sources: [inCursor] },
        { ...files, name: "dotted.name", sources: [inCodex] },
        { ...files, name: "tracker", sources: [inClaude] },
      ],
    },
    servers: { tracker },
    agentSwitches: true,
    turnedOff: ["from-a-plugin"],
  });
  for (const name of ["cursor-only", "dotted.name", "tracker"]) {
    await expect.element(agentSwitch(name)).not.toBeInTheDocument();
  }
  await agentSwitch("files").click();
  await expect.element(agentSwitch("files")).not.toBeChecked();
  await expect
    .element(page.getByText("Turned off in syy3code, but Cursor still starts it"))
    .toBeVisible();
  await agentSwitch("files").click();
  await expect.element(agentSwitch("files")).toBeChecked();
  // The only way back for a server no config file names.
  await agentSwitch("from-a-plugin").click();
  await expect.element(agentList().getByText("from-a-plugin")).not.toBeInTheDocument();
  expect(patches().map(({ input }) => input.patch)).toEqual([
    { setAgentMcpServerOff: { name: "files", off: true } },
    { setAgentMcpServerOff: { name: "files", off: false } },
    { setAgentMcpServerOff: { name: "from-a-plugin", off: false } },
  ]);
});

it("shows no agent switches on an environment that ignores them", async () => {
  await using _screen = await renderTools({ agents: found, turnedOff: ["files"] });
  await expect.element(button("Add files to syy3code")).toBeVisible();
  await expect.element(agentList().getByRole("switch")).not.toBeInTheDocument();
});

it("locks the agent switches without permission to change settings", async () => {
  await using _screen = await renderTools({
    agents: found,
    agentSwitches: true,
    denied: [AuthSettingsWriteScope],
  });
  await expect.element(agentSwitch("files")).toBeDisabled();
});
