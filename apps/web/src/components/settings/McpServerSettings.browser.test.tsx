import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("mcp-settings");
const state = vi.hoisted(() => ({
  agentTools: true,
  settings: null as unknown,
  updateSettings: vi.fn(),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => Atom.make(() => state.settings),
      configValueAtom: () =>
        Atom.make(() => ({ environment: { capabilities: { agentTools: state.agentTools } } })),
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { McpServerSettings } from "./McpServerSettings";

const tracker = {
  enabled: true,
  transport: {
    type: "stdio" as const,
    command: "tracker-mcp",
    args: [],
    env: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
  },
};
const settingsWith = (mcpServers: ServerSettings["mcpServers"]): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers,
});
const configuration = () => page.getByRole("textbox", { name: "Server configuration (JSON)" });
const save = () => page.getByRole("button", { name: "Save" }).click();

function renderSettings(options: {
  readonly servers: ServerSettings["mcpServers"];
  readonly saved?: ServerSettings["mcpServers"];
  readonly agentTools?: boolean;
}) {
  state.agentTools = options.agentTools ?? true;
  state.settings = settingsWith(options.servers);
  state.updateSettings.mockReset();
  if (options.saved !== undefined) {
    state.updateSettings.mockResolvedValue({
      _tag: "Success",
      value: settingsWith(options.saved),
    });
  }
  return render(<McpServerSettings environmentId={environmentId} />, { router: false });
}

it("adds a server and closes the form once the environment has it", async () => {
  await using screen = await renderSettings({ servers: {}, saved: { tracker } });
  await screen.getByRole("button", { name: "Add server" }).click();
  await screen.getByRole("textbox", { name: "Server name" }).fill("tracker");
  await configuration().fill(
    JSON.stringify({ transport: { type: "stdio", command: "tracker-mcp" } }),
  );
  await save();

  await expect.element(configuration()).not.toBeInTheDocument();
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        mcpServers: {
          tracker: {
            enabled: true,
            transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
          },
        },
      },
    },
  });
});

it("asks for the value again before a rename would lose a saved secret", async () => {
  await using screen = await renderSettings({ servers: { tracker } });
  await screen.getByRole("button", { name: "Edit" }).click();
  const env = [{ ...tracker.transport.env[0], name: "API_KEY" }];
  await configuration().fill(
    JSON.stringify({ ...tracker, transport: { ...tracker.transport, env } }),
  );
  await save();

  await expect.element(screen.getByText(/Enter the value again for API_KEY/)).toBeVisible();
  expect(state.updateSettings).not.toHaveBeenCalled();
});

it("refuses a key that saving would drop", async () => {
  await using screen = await renderSettings({ servers: { tracker } });
  await screen.getByRole("button", { name: "Edit" }).click();
  await configuration().fill(
    JSON.stringify({
      transport: { type: "http", url: "https://example.test/mcp", env: tracker.transport.env },
    }),
  );
  await save();

  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(state.updateSettings).not.toHaveBeenCalled();
});

it("keeps the form open when the environment drops the server", async () => {
  await using screen = await renderSettings({ servers: {}, saved: {} });
  await screen.getByRole("button", { name: "Add server" }).click();
  await screen.getByRole("textbox", { name: "Server name" }).fill("tracker");
  await configuration().fill(
    JSON.stringify({ transport: { type: "stdio", command: "tracker-mcp" } }),
  );
  await save();

  await expect.element(screen.getByText(/does not support this setting/)).toBeVisible();
  await expect.element(configuration()).toBeVisible();
});

it("offers no editing on an environment without MCP server settings", async () => {
  await using screen = await renderSettings({ servers: { tracker }, agentTools: false });
  await expect.element(screen.getByText(/does not support this setting/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add server" })).toBeDisabled();
});

it("adds no OAuth client, and clears a saved one the user deletes", async () => {
  const mail = {
    enabled: true,
    transport: { type: "http" as const, url: "https://mail.example.test/mcp", headers: [] },
  };
  const withClient = { ...mail, transport: { ...mail.transport, oauth: { clientId: "mine" } } };
  {
    await using screen = await renderSettings({ servers: { mail } });
    await screen.getByRole("button", { name: "Edit" }).click();
    await configuration().fill(JSON.stringify(withClient));
    await save();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  }
  await using screen = await renderSettings({ servers: { mail: withClient }, saved: { mail } });
  await screen.getByRole("button", { name: "Edit" }).click();
  await configuration().fill(JSON.stringify(mail));
  await save();
  await expect.element(configuration()).not.toBeInTheDocument();
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        mcpServers: { mail: { ...mail, transport: { ...mail.transport, oauth: null } } },
      },
    },
  });
});
