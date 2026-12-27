import type {
  EnvironmentMcpFailures,
  McpServerFailure,
} from "@t3tools/client-runtime/tools-settings";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type McpServerConfig,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  type ServerSettings,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";

const fake = vi.hoisted(() => ({
  denied: new Set<string>(),
  updateSettings: vi.fn(),
  signIn: vi.fn(),
}));
const settingsAtom = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
const policyAtom = Atom.make<ManagedPolicySummary | undefined>(undefined).pipe(Atom.keepAlive);
const failuresAtom = Atom.make<ReadonlyArray<EnvironmentMcpFailures>>([]).pipe(Atom.keepAlive);

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    !fake.denied.has(scope),
}));
vi.mock(import("../../state/presentation"), async (original) => ({
  ...(await original()),
  mcpFailuresByEnvironmentAtom: Atom.make((get) => get(failuresAtom)),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [{ environmentId: laptop, id: shop, title: "Shop" }] as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const configValueAtom = Atom.make((get) => ({
    environment: {
      capabilities: { agentTools: true, agentMcpServerUpdates: true, mcpGatewaySignIn: true },
    },
    managedPolicy: get(policyAtom),
  }));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => settingsAtom,
      configValueAtom: () => configValueAtom,
      mcpGatewaySignInStart: { label: "start", permissionAtom: () => Atom.make(true) },
    } as never,
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadEnvironment: {
      ...actual.threadEnvironment,
      mcpSignInStart: {
        label: "thread-start",
        permissionAtom: () => Atom.make(true),
        run: (_: unknown, value: unknown) => fake.signIn(value),
      },
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => fake.updateSettings) as never,
}));

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { closeMcpSignIn } from "../mcp/mcpSignInFlow";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { McpFailuresSection } from "./McpFailuresSection";
import { SettingsSidebarNav } from "./SettingsSidebarNav";

const laptop = EnvironmentId.make("failures-laptop");
const remote = EnvironmentId.make("failures-remote");
const shop = ProjectId.make("failures-shop");
const signIn = {
  threadId: ThreadId.make("failures-thread"),
  providerThreadId: ProviderThreadId.make("failures-provider-thread"),
};
const http: McpServerConfig = {
  enabled: true,
  transport: { type: "http", url: "https://mail.example.test/mcp", headers: [] },
};
const failure = (patch: Partial<McpServerFailure> = {}): McpServerFailure => ({
  name: "tracker",
  instanceId: ProviderInstanceId.make("claude"),
  provider: "Claude",
  canDisable: true,
  definedBy: "agent",
  projectId: null,
  ...patch,
});
const inLaptop = (
  ...failures: ReadonlyArray<McpServerFailure>
): ReadonlyArray<EnvironmentMcpFailures> => [{ environmentId: laptop, label: "Laptop", failures }];
const report = (environments: ReadonlyArray<EnvironmentMcpFailures>) =>
  act(() => appAtomRegistry.set(failuresAtom, environments));

const setup = (
  failures: ReadonlyArray<EnvironmentMcpFailures>,
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly policy?: ManagedPolicySummary;
    readonly denied?: ReadonlyArray<string>;
  } = {},
) => {
  localStorage.clear();
  closeMcpSignIn();
  fake.denied = new Set(options.denied);
  fake.signIn.mockReset().mockReturnValue(Effect.never);
  fake.updateSettings
    .mockReset()
    .mockImplementation(
      ({ input }: { readonly input: { readonly patch: ServerSettingsPatch } }) => {
        const next = applyServerSettingsPatch(appAtomRegistry.get(settingsAtom), input.patch);
        appAtomRegistry.set(settingsAtom, next);
        return Promise.resolve(AsyncResult.success(next));
      },
    );
  appAtomRegistry.set(settingsAtom, { ...DEFAULT_SERVER_SETTINGS, ...options.settings });
  appAtomRegistry.set(policyAtom, options.policy);
  appAtomRegistry.set(failuresAtom, failures);
};

const app = ({ tools = false, projectIds = null as ReadonlyArray<ProjectId> | null } = {}) => (
  <AppAtomRegistryProvider>
    <ToastProvider>
      <SidebarProvider defaultOpen>
        <SidebarChromeFooter isElectron={false} />
        {tools ? <McpFailuresSection environmentId={laptop} projectIds={projectIds} /> : null}
      </SidebarProvider>
    </ToastProvider>
  </AppAtomRegistryProvider>
);
const button = (name: string) => page.getByRole("button", { name, exact: true });
const marked = () => button("Settings: an MCP server needs attention");
const patches = () => fake.updateSettings.mock.calls.map(([{ input }]) => input.patch);

it("marks Settings until the failure was seen, and again when it comes back", async () => {
  setup(inLaptop(failure()));
  await using screen = await render(app(), { router: "/" });
  await expect.element(marked()).toBeVisible();

  await screen.rerender(app({ tools: true }));
  await expect.element(page.getByText("It did not start in Claude.")).toBeVisible();
  await expect.element(button("Settings")).toBeVisible();
  await screen.rerender(app());
  await expect.element(marked()).not.toBeInTheDocument();

  // Another failure is news even though the first one was seen.
  await report(inLaptop(failure(), failure({ name: "files" })));
  await expect.element(marked()).toBeVisible();
  // An environment that went away says nothing about its servers.
  await report([]);
  await report(inLaptop(failure()));
  await expect.element(button("Settings")).toBeVisible();
  await report(inLaptop());
  await report(inLaptop(failure()));
  await expect.element(marked()).toBeVisible();
});

it("turns off an agent's own server and one from settings, each in its own way", async () => {
  setup(
    inLaptop(
      failure(),
      failure({ name: "mail", definedBy: "settings", detail: "<b>connection refused</b>" }),
    ),
    { settings: { mcpServers: { mail: http } } },
  );
  await using _screen = await render(app({ tools: true }), { router: "/settings/tools" });
  // What a server answered is text, never markup.
  await expect.element(page.getByText("<b>connection refused</b>", { exact: true })).toBeVisible();
  await button("Turn off tracker in syy3code").click();
  await expect.element(page.getByRole("list", { name: "Needs attention" })).toHaveFocus();
  await button("Turn off mail in syy3code").click();
  expect(patches()).toEqual([
    { setAgentMcpServerOff: { name: "tracker", off: true } },
    {
      mcpServers: {
        mail: {
          enabled: false,
          transport: {
            type: "http",
            url: http.transport.type === "http" ? http.transport.url : "",
            headers: [],
          },
        },
      },
    },
  ]);
});

it("signs in for the thread that needed it, with the keyboard", async () => {
  setup(inLaptop(failure({ signIn })));
  await using _screen = await render(app({ tools: true }), { router: "/settings/tools" });
  await expect.element(page.getByText("Claude needs a sign-in to use it.")).toBeVisible();
  await act(() => (button("Sign in to tracker").element() as HTMLElement).focus());
  await userEvent.keyboard("{Enter}");
  expect(fake.signIn).toHaveBeenCalledExactlyOnceWith({
    environmentId: laptop,
    input: { ...signIn, server: "tracker" },
  });
  await userEvent.keyboard("{Tab}");
  await expect.element(button("Turn off tracker in syy3code")).toHaveFocus();
});

it("offers no switch where one wouldn't work, and says what to do instead", async () => {
  setup(inLaptop(failure({ provider: "Codex", canDisable: false })));
  await using _screen = await render(app({ tools: true }), { router: "/settings/tools" });
  await expect
    .element(page.getByText(/syy3code can't turn it off. To stop it, change Codex's own config/))
    .toBeVisible();
  await expect.element(button("Turn off tracker in syy3code")).not.toBeInTheDocument();
});

it.each([
  ["without permission to change settings", { denied: [AuthSettingsWriteScope] }],
  [
    "under an administrator's lock",
    { policy: { organization: "Example Org", lockedSettings: ["disabledAgentMcpServers"] } },
  ],
])("can't turn a server off %s", async (_, options) => {
  setup(inLaptop(failure()), options);
  await using _screen = await render(app({ tools: true }), { router: "/settings/tools" });
  await expect.element(button("Turn off tracker in syy3code")).toBeDisabled();
});

it("lists a project's failures with those every project shares", async () => {
  setup(
    inLaptop(
      failure({ name: "ours", definedBy: "project", projectId: shop }),
      failure({ name: "theirs", definedBy: "project", projectId: ProjectId.make("other") }),
      failure({ name: "shared", reason: "unset-variables", unsetVariables: ["SHOP_KEY"] }),
    ),
    { denied: [AuthProvidersManageScope] },
  );
  await using _screen = await render(app({ tools: true, projectIds: [shop] }), {
    router: "/settings/tools",
  });
  await expect.element(page.getByText("Only in Shop")).toBeVisible();
  await expect.element(page.getByText(/aren't set: SHOP_KEY\./)).toBeVisible();
  await expect.element(page.getByText("theirs")).not.toBeInTheDocument();
});

it("leads from the settings list to each environment's failures", async () => {
  setup([
    ...inLaptop(failure(), failure({ provider: "Codex" })),
    { environmentId: remote, label: "Remote", failures: [failure(), failure({ name: "files" })] },
  ]);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider defaultOpen>
        <SettingsSidebarNav pathname="/settings/general" />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/settings/general" },
  );
  await expect.element(button("1 MCP server needs attention (Laptop)")).toBeVisible();
  await button("2 MCP servers need attention (Remote)").click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/tools"));
  expect(screen.router?.state.location.search).toMatchObject({ machine: remote });
  await report(inLaptop());
  await expect.element(page.getByText(/attention/)).not.toBeInTheDocument();
});
