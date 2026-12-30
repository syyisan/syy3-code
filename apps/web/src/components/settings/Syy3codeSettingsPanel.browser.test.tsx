import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import "../../index.css";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const decodeServerConfig = Schema.decodeSync(ServerConfig);
const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const makeConfig = (
  environmentId: EnvironmentId,
  label: string,
  settings: object = {},
  capabilities: object = { webhookNotifications: true },
) =>
  decodeServerConfig({
    environment: {
      environmentId,
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities,
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: `/workspace/${label}`,
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings,
    // Inert compatibility key upstream clients require; this fork exports nothing.
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
  });

const deskId = EnvironmentId.make("desk");
const labId = EnvironmentId.make("lab");
const quietId = EnvironmentId.make("quiet");
const awayId = EnvironmentId.make("away");
const codexInstanceId = ProviderInstanceId.make("codex");
const makeEnvironment = (
  environmentId: EnvironmentId,
  label: string,
  options: {
    settings?: object;
    connected?: boolean;
    capabilities?: object;
    /** Keeps the last config of a disconnected environment, as the app does. */
    cachedConfig?: boolean;
  } = {},
): EnvironmentPresentation => ({
  environmentId,
  label,
  displayUrl: `http://${label}:12345`,
  relayManaged: false,
  pinned: false,
  entry: {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: `http://${label}:12345`,
      wsBaseUrl: `ws://${label}:12345/ws`,
    }),
    profile: Option.none(),
    enabled: true,
  },
  connection: {
    phase: options.connected === false ? "reconnecting" : "connected",
    error: null,
    traceId: null,
  },
  refusedRouteIds: [],
  serverConfig:
    options.connected === false && !options.cachedConfig
      ? null
      : makeConfig(environmentId, label, options.settings, options.capabilities),
});
const environments = [
  makeEnvironment(deskId, "Desk"),
  makeEnvironment(labId, "Lab"),
  makeEnvironment(quietId, "Quiet", {
    settings: { deleteOneTimeTasksAfterSuccess: false },
    capabilities: {},
  }),
  makeEnvironment(awayId, "Away", { connected: false }),
];
const codexProvider = (slug: string, name: string) =>
  decodeServerProvider({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug, name, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });
const providersByEnvironment = new Map([
  [deskId, [codexProvider("desk-model", "Desk Model")]],
  [labId, [codexProvider("lab-model", "Lab Model")]],
]);
const projects: Project[] = [
  {
    id: ProjectId.make("shared-project"),
    environmentId: deskId,
    title: "Shared project",
    workspaceRoot: "/workspace/shared",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
  {
    id: ProjectId.make("quiet-project"),
    environmentId: quietId,
    title: "Quiet project",
    workspaceRoot: "/workspace/quiet",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

const saved = vi.hoisted(() => ({
  requests: [] as Array<{ environmentId: string; patch: object }>,
}));

/** Names this computer's environment. */
const local = vi.hoisted(() => ({ set: (_environmentId: EnvironmentId | null) => {} }));

// Only the RPC edge is replaced, so the scope picker, rows and write planning are real.
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => (request: { environmentId: string; input: { patch: object } }) => {
    saved.requests.push({ environmentId: request.environmentId, patch: request.input.patch });
    return Promise.resolve(
      AsyncResult.success(
        environments.find((candidate) => candidate.environmentId === request.environmentId)!
          .serverConfig!.settings,
      ),
    );
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    // A new list each time, as the app gives when a connection changes.
    environments: [...environments],
    presentationById: new Map(),
  }),
  useEnvironmentProviders: () => providersByEnvironment,
  usePrimaryEnvironmentId: () => deskId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: (environmentId: EnvironmentId) =>
    environments.find((candidate) => candidate.environmentId === environmentId) ?? null,
}));
vi.mock(import("../../state/primaryEnvironment"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    localEnvironmentIdAtom: Atom.make<EnvironmentId | null>((get) => {
      local.set = (environmentId) => get.setSelf(environmentId);
      return null;
    }),
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([deskId, labId, quietId]),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.serverConfig!]),
    ),
}));

import { SettingsScopeBoundary } from "./SettingsScopeBoundary";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { SETTINGS_DEVICE_ONLY_PATHS, SettingsScopeSentence } from "./SettingsScopeSentence";
import { Syy3codeSettingsPanel } from "./Syy3codeSettingsPanel";

const groups = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: deskId,
  resolveEnvironmentLabel: () => "Desk",
});
const group = groups.find((candidate) => candidate.displayName === "Shared project");
const quietGroup = groups.find((candidate) => candidate.displayName === "Quiet project");
const isInert = (element: Element) => element.closest("[inert]") !== null;

type PanelSearch = { project?: string; machine?: string; checkout?: string };
const panel = (search: PanelSearch) => (
  <SettingsScopeProvider search={search} onChange={() => {}}>
    <SettingsScopeSentence />
    <SettingsScopeBoundary pathname="/settings/syy3code">
      <Syy3codeSettingsPanel />
    </SettingsScopeBoundary>
  </SettingsScopeProvider>
);
const renderPanel = (search: PanelSearch) => {
  saved.requests.length = 0;
  return render(panel(search), { router: "/settings/syy3code" });
};

it("offers the scope picker on the syy3code tab", async () => {
  // The harness does not carry the route, so the page registration is checked directly.
  expect(SETTINGS_DEVICE_ONLY_PATHS.has("/settings/syy3code")).toBe(false);
  await using screen = await renderPanel({});

  await expect.element(screen.getByText("Applying settings for").first()).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Environment scope/ }).first())
    .toBeVisible();
});

it("saves the one-time task setting on the selected environment only", async () => {
  await using screen = await renderPanel({ machine: labId });

  await userEvent.click(
    screen.getByRole("switch", { name: "Delete one-time tasks after success" }),
  );

  await expect.poll(() => saved.requests.length).toBe(1);
  expect(saved.requests[0]).toEqual({
    environmentId: labId,
    patch: { deleteOneTimeTasksAfterSuccess: false },
  });
});

it("saves the one-time task setting on every environment under all environments", async () => {
  await using screen = await renderPanel({});

  await userEvent.click(
    screen.getByRole("switch", { name: "Delete one-time tasks after success" }),
  );

  await expect.poll(() => saved.requests.length).toBe(3);
  expect(saved.requests.map((request) => request.environmentId).toSorted()).toEqual([
    deskId,
    labId,
    quietId,
  ]);
});

it.each([
  { scope: "a project", search: { project: group!.projectKey } },
  {
    scope: "a checkout",
    search: { project: group!.projectKey, checkout: group!.memberProjects[0]!.physicalProjectKey },
  },
])("keeps the settings read-only for $scope", async ({ search }) => {
  await using screen = await renderPanel(search);

  expect(
    isInert(screen.getByRole("switch", { name: "Delete one-time tasks after success" }).element()),
  ).toBe(true);
  expect(isInert(screen.getByRole("combobox", { name: "When closing the window" }).element())).toBe(
    true,
  );
  expect(saved.requests).toEqual([]);
});

it.each([
  { target: "a disconnected environment", search: { machine: awayId } },
  { target: "a deleted project", search: { project: "deleted-project" } },
])("keeps the window close behavior editable for $target", async ({ search }) => {
  await using screen = await renderPanel(search);

  await expect
    .element(screen.getByRole("combobox", { name: "When closing the window" }))
    .toBeVisible();
  expect(isInert(screen.getByRole("combobox", { name: "When closing the window" }).element())).toBe(
    false,
  );
  expect(
    isInert(screen.getByRole("switch", { name: "Delete one-time tasks after success" }).element()),
  ).toBe(true);
});

it("offers no reset for a setting the project scope cannot change", async () => {
  await using screen = await renderPanel({ project: quietGroup!.projectKey });

  await expect
    .element(screen.getByRole("switch", { name: "Delete one-time tasks after success" }))
    .toBeVisible();
  await expect
    .element(
      screen.getByRole("button", { name: "Reset delete one-time tasks after success to default" }),
    )
    .not.toBeInTheDocument();
});

it("keeps the window close behavior editable under all projects", async () => {
  await using screen = await renderPanel({});

  expect(isInert(screen.getByRole("combobox", { name: "When closing the window" }).element())).toBe(
    false,
  );
});

it.each([
  {
    chosen: "the selected environment",
    search: { machine: labId },
    source: "Lab",
    model: "Lab Model",
  },
  { chosen: "the first environment under all", search: {}, source: "Desk", model: "Desk Model" },
  // The choice belongs to this device, so a disconnected environment does not take it away.
  {
    chosen: "a connected one while offline",
    search: { machine: awayId },
    source: "Desk",
    model: "Desk Model",
  },
])("offers and names the side chat models of $chosen", async ({ search, source, model }) => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, sideChatDefaultModelSelection: null });
  await using screen = await renderPanel(search);

  await expect.element(screen.getByText(`Showing models from ${source}.`)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /Inherit parent model/ }));
  const options = page.getByRole("option");
  await expect.element(options.filter({ hasText: model })).toBeVisible();
  expect(options.elements()).toHaveLength(1);
  await userEvent.click(options.first());

  await vi.waitFor(() =>
    expect(getClientSettings().sideChatDefaultModelSelection).toMatchObject({
      instanceId: "codex",
      model: model.toLowerCase().replaceAll(" ", "-"),
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Reset side chat model" }));
  await vi.waitFor(() => expect(getClientSettings().sideChatDefaultModelSelection).toBeNull());
});

const customModels = (...slugs: string[]) => ({
  providerInstances: { codex: { driver: "codex", config: { customModels: slugs } } },
});
function setEnvironments(...next: EnvironmentPresentation[]) {
  const previous = environments.splice(0, environments.length, ...next);
  return { [Symbol.dispose]: () => void environments.splice(0, environments.length, ...previous) };
}
function setSideChatModel(selection: ClientSettings["sideChatDefaultModelSelection"]) {
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...previous, sideChatDefaultModelSelection: selection });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(previous) };
}
const offeredModels = () =>
  page
    .getByRole("option")
    .elements()
    .map((option) => option.textContent);

it("switches the side chat models, custom ones included, when the selected environment disconnects", async () => {
  const lab = { settings: customModels("lab-custom") };
  const desk = makeEnvironment(deskId, "Desk", { settings: customModels("desk-custom") });
  using _models = setSideChatModel({ instanceId: codexInstanceId, model: "lab-custom" });
  using _environments = setEnvironments(desk, makeEnvironment(labId, "Lab", lab));
  await using screen = await renderPanel({ machine: labId });

  await userEvent.click(screen.getByRole("button", { name: "lab-custom", exact: true }));
  await vi.waitFor(() =>
    expect(offeredModels()).toEqual([
      expect.stringContaining("Lab Model"),
      expect.stringContaining("lab-custom"),
    ]),
  );
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(offeredModels()).toEqual([]));

  environments.splice(1, 1, makeEnvironment(labId, "Lab", { ...lab, connected: false }));
  await screen.rerender(panel({ machine: labId }));

  // The saved choice stays, though the environment standing in does not offer it.
  await userEvent.click(screen.getByRole("button", { name: "lab-custom (Unavailable)" }));
  await vi.waitFor(() =>
    expect(offeredModels()).toEqual([
      expect.stringContaining("Desk Model"),
      expect.stringContaining("desk-custom"),
    ]),
  );
  expect(getClientSettings().sideChatDefaultModelSelection).toEqual({
    instanceId: "codex",
    model: "lab-custom",
  });
});

it("offers a connected environment's side chat models before a disconnected one's last known", async () => {
  using _models = setSideChatModel(null);
  using _environments = setEnvironments(
    makeEnvironment(deskId, "Desk", { connected: false, cachedConfig: true }),
    makeEnvironment(labId, "Lab"),
    makeEnvironment(awayId, "Away", { connected: false }),
  );
  await using screen = await renderPanel({ machine: awayId });

  await userEvent.click(screen.getByRole("button", { name: /Inherit parent model/ }));
  await vi.waitFor(() => expect(offeredModels()).toEqual([expect.stringContaining("Lab Model")]));
});

it("offers this computer's side chat models first while the selected environment is offline", async () => {
  using _models = setSideChatModel(null);
  using cleanup = new DisposableStack();
  cleanup.defer(() => local.set(null));
  await using screen = await renderPanel({ machine: awayId });
  await act(() => local.set(labId));

  await userEvent.click(screen.getByRole("button", { name: /Inherit parent model/ }));
  await vi.waitFor(() => expect(offeredModels()).toEqual([expect.stringContaining("Lab Model")]));
});

it("offers no side chat model when the selected environment turned its provider off", async () => {
  using _models = setSideChatModel(null);
  using _environments = setEnvironments(
    makeEnvironment(deskId, "Desk"),
    makeEnvironment(labId, "Lab", {
      settings: { providerInstances: { codex: { driver: "codex", enabled: false } } },
    }),
  );
  await using screen = await renderPanel({ machine: labId });

  await expect.element(screen.getByText("Inherit parent model", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Inherit parent model/ }))
    .not.toBeInTheDocument();
});

it("shows a desktop notice for the desktop controls on web, and keeps the side chat model", async () => {
  using _models = setSideChatModel(null);
  using _environments = setEnvironments(makeEnvironment(deskId, "Desk"));
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <Syy3codeSettingsPanel desktop={false} />
    </SettingsScopeProvider>,
    { router: "/settings/syy3code" },
  );

  await expect
    .element(screen.getByRole("combobox", { name: "When closing the window" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("These settings are only available in the desktop app."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Refresh usage periodically" }))
    .toBeVisible();
  // One environment has only its own models to show.
  await expect.element(screen.getByText(/Showing models from/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /Inherit parent model/ }));
  await userEvent.click(page.getByRole("option", { name: /Desk Model/ }));
  await vi.waitFor(() =>
    expect(getClientSettings().sideChatDefaultModelSelection).toMatchObject({
      model: "desk-model",
    }),
  );
});

it("saves how often agents may read usage again, and periodic reads", async () => {
  await using screen = await renderPanel({ machine: labId });
  const minutes = screen.getByRole("textbox", { name: "Agent usage refresh interval in minutes" });
  const periodic = screen.getByRole("switch", { name: "Refresh usage periodically" });

  await expect.element(minutes).toHaveValue("10");
  await expect.element(periodic).not.toBeChecked();
  await userEvent.fill(minutes, "2000");
  await userEvent.keyboard("{Enter}");
  await userEvent.click(periodic);

  await expect.poll(() => saved.requests.length).toBe(2);
  expect(saved.requests).toEqual([
    { environmentId: labId, patch: { agentUsageRefreshMinutes: 1440 } },
    { environmentId: labId, patch: { refreshUsagePeriodically: true } },
  ]);
});

it("applies a notification preset to the selected environment", async () => {
  await using screen = await renderPanel({ machine: labId });

  await expect.element(screen.getByRole("switch", { name: "Turn finished" })).not.toBeChecked();
  await userEvent.click(screen.getByRole("combobox", { name: "Notify me about" }));
  await userEvent.click(screen.getByRole("option", { name: "Everything" }));

  await expect.poll(() => saved.requests.length).toBe(1);
  expect(saved.requests[0]).toEqual({
    environmentId: labId,
    patch: {
      webhookNotifications: {
        notifyOnCompletion: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnFailure: true,
        notifyOnAgent: true,
      },
    },
  });
});

it("saves only an https webhook URL", async () => {
  await using screen = await renderPanel({ machine: labId });
  const input = screen.getByLabelText("Webhook URL");

  await userEvent.fill(input, "http://hooks.example.test/notify");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Enter a public https:// address.")).toBeVisible();
  expect(saved.requests).toEqual([]);

  await userEvent.fill(input, "https://hooks.example.test/notify");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saved.requests.length).toBe(1);
  expect(saved.requests[0]).toEqual({
    environmentId: labId,
    patch: { webhookNotifications: { url: "https://hooks.example.test/notify" } },
  });
});

it("asks for one environment before taking a webhook URL", async () => {
  const quiet = environments[2]!;
  environments[2] = makeEnvironment(quietId, "Quiet");
  try {
    await using screen = await renderPanel({});

    await expect
      .element(screen.getByText(/Select one environment to set its webhook/))
      .toBeVisible();
    await expect.element(screen.getByLabelText("Webhook URL")).not.toBeInTheDocument();
  } finally {
    environments[2] = quiet;
  }
});

it("tells the user to update a server without webhook notifications", async () => {
  await using screen = await renderPanel({ machine: quietId });

  await expect
    .element(screen.getByText("Update Quiet to use webhook notifications."))
    .toBeVisible();
  await expect.element(screen.getByLabelText("Webhook URL")).not.toBeInTheDocument();
});

it("shows notification settings on web too", async () => {
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: labId }} onChange={() => {}}>
      <Syy3codeSettingsPanel desktop={false} />
    </SettingsScopeProvider>,
    { router: "/settings/syy3code" },
  );

  await expect.element(screen.getByLabelText("Webhook URL")).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Approval needed" })).toBeChecked();
});

it("keeps the scheduled tasks page, and an open editor's draft, while its machine is disconnected", async () => {
  const renderPage = (pathname: string) =>
    render(
      <SettingsScopeProvider search={{ machine: awayId }} onChange={() => {}}>
        <SettingsScopeBoundary pathname={pathname}>
          <p>Page content</p>
        </SettingsScopeBoundary>
      </SettingsScopeProvider>,
      { router: pathname },
    );
  {
    await using screen = await renderPage("/settings/scheduled-tasks");
    await expect.element(screen.getByText("Page content")).toBeVisible();
  }
  await using screen = await renderPage("/settings/providers");
  await expect
    .poll(() => document.body.innerText)
    .toContain("Reconnect Away to change its settings.");
  expect(screen.getByText("Page content").query()).toBeNull();
});

it("keeps syy3code in the tray and offers notifications while they are off", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  cleanup.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32"));
  cleanup.use(vi.spyOn(Notification, "requestPermission").mockResolvedValue("granted"));
  __setClientSettingsForTests({ ...previous, notificationMode: "sound" });
  await using screen = await renderPanel({});
  const turnOn = screen.getByRole("button", { name: "Turn on notifications" });
  await expect.element(turnOn).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("combobox", { name: "When closing the window" }));
  await userEvent.click(page.getByRole("option", { name: "Keep in tray" }));
  await vi.waitFor(() => expect(getClientSettings().windowCloseBehavior).toBe("tray"));
  await expect.element(screen.getByText(/minimized instead/)).toBeVisible();

  await userEvent.click(turnOn);
  await vi.waitFor(() =>
    expect(getClientSettings().notificationMode).toBe("notifications-and-sound"),
  );
  await expect.element(turnOn).not.toBeInTheDocument();
});

it("does not offer the tray on macOS", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await using screen = await renderPanel({});

  await userEvent.click(screen.getByRole("combobox", { name: "When closing the window" }));
  await expect.element(page.getByRole("option", { name: "Always minimize" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Keep in tray" })).not.toBeInTheDocument();
});
