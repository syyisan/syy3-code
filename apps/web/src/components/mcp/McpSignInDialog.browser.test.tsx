import {
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  ProviderThreadId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import type { ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";

const fake = vi.hoisted(() => ({
  start: vi.fn(),
  complete: vi.fn(),
  updateSettings: vi.fn(),
  openExternal: vi.fn(),
  denied: new Set<string>(),
}));
const settingsAtom = Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
const environmentAtom = Atom.make<{
  readonly signIn: boolean;
  readonly agentSwitches?: boolean;
  readonly policy?: ManagedPolicySummary;
}>({ signIn: true }).pipe(Atom.keepAlive);
const allowedAtom = Atom.make(true).pipe(Atom.keepAlive);

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ shell: { openExternal: fake.openExternal } }) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    !fake.denied.has(scope),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const configValueAtom = Atom.make((get) => {
    const { signIn, agentSwitches, policy } = get(environmentAtom);
    return {
      environment: {
        capabilities: {
          ...(signIn && { mcpGatewaySignIn: true }),
          ...(agentSwitches && { agentMcpServerUpdates: true }),
        },
      },
      managedPolicy: policy,
    };
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => settingsAtom,
      configValueAtom: () => configValueAtom,
      mcpGatewayServers: () => Atom.make(null),
      updateSettings: {
        label: "settings",
        run: (_: unknown, value: unknown) => fake.updateSettings(value),
      },
      mcpGatewaySignInStart: {
        label: "start",
        run: (_: unknown, value: unknown) => fake.start(value),
      },
      mcpGatewaySignInComplete: {
        label: "complete",
        run: (_: unknown, value: unknown) => fake.complete(value),
      },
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
        permissionAtom: () => allowedAtom,
        run: (_: unknown, value: unknown) => fake.start(value),
      },
      mcpSignInComplete: {
        label: "thread-complete",
        run: (_: unknown, value: unknown) => fake.complete(value),
      },
    } as never,
  };
});

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { McpSignInAction } from "../chat/McpSignInAction";
import { ToastProvider } from "../ui/toast";
import { McpSignInDialogHost } from "./McpSignInDialog";
import {
  closeMcpSignIn,
  MCP_SIGN_IN_MINUTES,
  startMcpSignIn,
  useMcpSignInFlow,
} from "./mcpSignInFlow";

const laptop = EnvironmentId.make("sign-in-laptop");
const threadId = ThreadId.make("sign-in-thread");
const providerThreadId = ProviderThreadId.make("sign-in-provider-thread");
const target = {
  environmentId: laptop,
  server: "tracker",
  address: "https://tracker.example.test/mcp",
};
const returnsTo = (port: number) => `http://127.0.0.1:${port}/callback`;
const signInPage = (state: string, port = 41234) =>
  `https://login.example.test/authorize?client_id=c&state=${state}&redirect_uri=${encodeURIComponent(returnsTo(port))}`;
const returned = (state: string, port = 41234) => `${returnsTo(port)}?code=secret&state=${state}`;

const opens = (url: string | null) => Effect.succeed({ authorizationUrl: url });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const field = () => page.getByRole("textbox", { name: /paste it here/ });
const finish = async (address: string) => {
  await field().fill(address);
  await button("Finish sign-in").click();
};

const renderDialog = (
  children?: ReactNode,
  options: {
    readonly allowed?: boolean;
    readonly signIn?: boolean;
    readonly agentSwitches?: boolean;
    readonly policy?: ManagedPolicySummary;
    readonly denied?: ReadonlyArray<string>;
  } = {},
) => {
  const { allowed = true, signIn = true, agentSwitches = false, policy, denied } = options;
  closeMcpSignIn();
  fake.denied = new Set(denied);
  fake.start.mockReset().mockReturnValue(opens(signInPage("s1")));
  fake.complete.mockReset().mockReturnValue(Effect.succeed({}));
  fake.updateSettings.mockReset().mockReturnValue(Effect.succeed(DEFAULT_SERVER_SETTINGS));
  fake.openExternal.mockReset().mockResolvedValue(undefined);
  appAtomRegistry.set(settingsAtom, DEFAULT_SERVER_SETTINGS);
  appAtomRegistry.set(environmentAtom, { signIn, agentSwitches, ...(policy && { policy }) });
  appAtomRegistry.set(allowedAtom, allowed);
  return render(
    <AppAtomRegistryProvider>
      <ToastProvider>
        {children}
        <McpSignInDialogHost />
      </ToastProvider>
    </AppAtomRegistryProvider>,
  );
};

it("says where it goes before opening the page, and signs in with the pasted address", async () => {
  await using _screen = await renderDialog();
  await act(() => startMcpSignIn(target));
  await expect.element(page.getByText("https://tracker.example.test/mcp")).toBeVisible();
  await expect
    .element(page.getByText("https://login.example.test/authorize", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText(returnsTo(41234), { exact: true })).toBeVisible();
  expect(fake.openExternal).not.toHaveBeenCalled();

  await button("Open sign-in page").click();
  expect(fake.openExternal).toHaveBeenCalledExactlyOnceWith(signInPage("s1"));
  await finish(returned("s1"));
  await expect.element(page.getByRole("dialog", { name: /Sign in to/ })).not.toBeInTheDocument();
  await expect.element(page.getByText("Signed in to tracker").first()).toBeInTheDocument();
  expect(fake.complete).toHaveBeenCalledExactlyOnceWith({
    environmentId: laptop,
    input: { server: "tracker", callbackUrl: returned("s1") },
  });
  expect(useMcpSignInFlow.getState().flow).toBeNull();
});

it("works with the keyboard alone", async () => {
  await using _screen = await renderDialog();
  await act(() => startMcpSignIn(target));
  await expect.element(button("Open sign-in page")).toHaveFocus();
  await userEvent.keyboard("{Enter}{Tab}{Tab}");
  await expect.element(field()).toHaveFocus();
  await userEvent.keyboard("no address{Enter}");
  await expect.element(page.getByRole("alert")).toMatchTextContent(/That is not an address/);
  await expect.element(field()).toHaveFocus();
  await expect.element(field()).toHaveAccessibleDescription(/That is not an address/);
  await userEvent.keyboard("{Escape}");
  expect(useMcpSignInFlow.getState().flow).toBeNull();
  expect(fake.openExternal).toHaveBeenCalledOnce();
});

it("keeps a mistaken paste to itself, and says what to copy", async () => {
  await using _screen = await renderDialog();
  await act(() => startMcpSignIn(target));
  for (const [pasted, problem] of [
    [signInPage("s1"), /That is the sign-in page itself/],
    [returnsTo(41234), /Part of the address is missing/],
    [returned("s0"), /from an earlier try/],
    ["https://news.example.test/", /starts with http:\/\/127\.0\.0\.1:41234\/callback/],
  ] as const) {
    await finish(pasted);
    await expect.element(page.getByRole("alert")).toMatchTextContent(problem);
  }
  expect(fake.complete).not.toHaveBeenCalled();
});

it("starts over after another window took the sign-in, without the old address", async () => {
  await using _screen = await renderDialog();
  await act(() => startMcpSignIn(target));
  fake.complete.mockReturnValue(Effect.die(new Error("This sign-in is no longer open.")));
  await finish(returned("s1"));
  await expect.element(page.getByText("This sign-in is no longer open.")).toBeVisible();
  await expect.element(page.getByText(/only the newest one works/)).toBeVisible();

  fake.start.mockReturnValue(opens(signInPage("s2", 45678)));
  await button("Start over").click();
  await expect.element(page.getByText(returnsTo(45678), { exact: true })).toBeVisible();
  await expect.element(field()).toHaveValue("");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

const thread = { threadId, providerThreadId };

it.each([
  ["settings", target],
  ["a thread", { ...target, thread }],
])("notices that T3's sign-in from %s ran out, and lets go of the addresses", async (_, from) => {
  await using _screen = await renderDialog();
  fake.start.mockReturnValue(Effect.succeed({ authorizationUrl: signInPage("s1"), byT3: true }));
  const started = new Date("2026-01-01T00:00:00Z");
  vi.setSystemTime(started);
  try {
    await act(() => startMcpSignIn(from));
    await expect.element(page.getByText(/It works for/)).toBeVisible();
    vi.setSystemTime(started.getTime() + (MCP_SIGN_IN_MINUTES * 60 + 1) * 1000);
    await finish(returned("s1"));
    await expect.element(page.getByText(/took too long/)).toBeVisible();
    await expect.element(field()).not.toBeInTheDocument();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    expect(JSON.stringify(useMcpSignInFlow.getState())).not.toContain("s1");
    await button("Try again").click();
    await expect.element(field()).toHaveValue("");
  } finally {
    vi.useRealTimers();
  }
  expect(fake.complete).not.toHaveBeenCalled();
});

it("leaves an agent's own sign-in to the agent's time", async () => {
  await using _screen = await renderDialog();
  const started = new Date("2026-01-01T00:00:00Z");
  vi.setSystemTime(started);
  try {
    await act(() => startMcpSignIn({ ...target, thread }));
    await expect.element(field()).toBeVisible();
    await expect.element(page.getByText(/It works for/)).not.toBeInTheDocument();
    vi.setSystemTime(started.getTime() + (MCP_SIGN_IN_MINUTES * 60 + 1) * 1000);
    await finish(returned("s1"));
    await vi.waitFor(() => expect(fake.complete).toHaveBeenCalledOnce());
  } finally {
    vi.useRealTimers();
  }
});

it("ends with Cancel, whatever the server answers afterwards", async () => {
  await using _screen = await renderDialog();
  const answer = Promise.withResolvers<{ authorizationUrl: string }>();
  fake.start.mockReturnValue(Effect.promise(() => answer.promise));
  const started = startMcpSignIn(target);
  await expect.element(page.getByText("Asking the server…")).toBeVisible();
  await expect.element(button("Finish sign-in")).toBeDisabled();
  await button("Cancel").click();
  answer.resolve({ authorizationUrl: signInPage("s1") });
  await started;
  expect(useMcpSignInFlow.getState().flow).toBeNull();
  await expect.element(page.getByRole("dialog", { name: /Sign in to/ })).not.toBeInTheDocument();
});

it.each(["javascript:alert(1)", "https://accounts.example.test@login.example.test/authorize"])(
  "offers no way to open a page that isn't a plain web address: %s",
  async (url) => {
    await using _screen = await renderDialog();
    fake.start.mockReturnValue(opens(url));
    await act(() => startMcpSignIn(target));
    await expect.element(page.getByRole("alert")).toMatchTextContent(/not a web address/);
    await expect.element(button("Open sign-in page")).not.toBeInTheDocument();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    await button("Try again").click();
    await vi.waitFor(() => expect(fake.start).toHaveBeenCalledTimes(2));
  },
);

it("offers the link when the browser can't be opened", async () => {
  await using _screen = await renderDialog();
  fake.openExternal.mockRejectedValue(new Error(`Failed to open ${signInPage("s1")}`));
  await act(() => startMcpSignIn(target));
  await button("Open sign-in page").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/Copy the link and open it/);
  await expect.element(page.getByText(/state=s1/)).not.toBeInTheDocument();
});

const notice = (
  <McpSignInAction
    environmentId={laptop}
    threadId={threadId}
    providerThreadId={providerThreadId}
    server="tracker"
    noticeAt={0}
  />
);

it("signs in from a thread, for that thread", async () => {
  await using _screen = await renderDialog(notice);
  await button("Sign in to tracker").click();
  await finish(returned("s1"));
  await vi.waitFor(() => expect(fake.complete).toHaveBeenCalledOnce());
  expect(fake.complete).toHaveBeenCalledWith({
    environmentId: laptop,
    input: { threadId, providerThreadId, server: "tracker", callbackUrl: returned("s1") },
  });
});

it("stops and restores a server's notices for every device", async () => {
  await using _screen = await renderDialog(notice);
  appAtomRegistry.set(settingsAtom, { ...DEFAULT_SERVER_SETTINGS, dismissedMcpSignIns: ["mail"] });
  await button("Don't ask to sign in to tracker again").click();
  appAtomRegistry.set(settingsAtom, {
    ...DEFAULT_SERVER_SETTINGS,
    dismissedMcpSignIns: ["mail", "tracker"],
  });
  await button("Ask to sign in to tracker again").click();
  expect(fake.updateSettings.mock.calls.map(([{ input }]) => input.patch)).toEqual([
    { dismissedMcpSignIns: ["mail", "tracker"] },
    { dismissedMcpSignIns: ["mail"] },
  ]);
});

it("turns an agent's own server off from its notice, and back on", async () => {
  await using _screen = await renderDialog(notice, { agentSwitches: true });
  await button("Turn off tracker in syy3code").click();
  appAtomRegistry.set(settingsAtom, {
    ...DEFAULT_SERVER_SETTINGS,
    disabledAgentMcpServers: ["tracker"],
  });
  await expect.element(page.getByText("Turned off")).toBeVisible();
  await expect.element(button("Sign in to tracker")).not.toBeInTheDocument();
  await button("Turn tracker back on").click();
  expect(fake.updateSettings.mock.calls.map(([{ input }]) => input.patch)).toEqual([
    { setAgentMcpServerOff: { name: "tracker", off: true } },
    { setAgentMcpServerOff: { name: "tracker", off: false } },
  ]);
});

it("explains in a thread why this connection can't sign in", async () => {
  await using screen = await renderDialog(notice, { allowed: false });
  await expect.element(page.getByText("No permission to sign in")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it.each([
  ["an older environment", { signIn: false }],
  ["a connection that can't change settings", { denied: [AuthSettingsWriteScope] }],
  [
    "a setting an administrator manages",
    { policy: { organization: "Example Org", lockedSettings: ["dismissedMcpSignIns"] } },
  ],
])("doesn't offer to stop asking on %s", async (_, options) => {
  await using _screen = await renderDialog(notice, options);
  await expect.element(button("Sign in to tracker")).toBeVisible();
  await expect.element(button("Don't ask to sign in to tracker again")).not.toBeInTheDocument();
});
