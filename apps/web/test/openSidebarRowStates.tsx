import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CALM_HOST_PRESSURE, ThreadId, type AuthEnvironmentScope } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { vi } from "vite-plus/test";

import { AppRoot } from "~/AppRoot";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  emitServerConfig,
  emitTerminalMetadata,
  installFakeEnvironment,
  type FakeThread,
} from "./fakeEnvironment";
import { SIDEBAR_ROW_STATES, SIDEBAR_ROW_STATES_NOW } from "./fixtures/sidebarRowStates";
import { act, fakeTimers, render } from "./render";

export const sidebarRow = (name: string) =>
  document.querySelector<HTMLElement>(`[data-sidebar-row="${ENVIRONMENT_ID}:${name}"]`);

/** The whole app with a thread for every row state, all shelves open and the clock frozen. */
export async function openSidebarRowStates(
  settings: Partial<ClientSettings> = {},
  {
    threads = SIDEBAR_ROW_STATES,
    path = "/",
    scopes,
  }: {
    readonly threads?: ReadonlyArray<FakeThread>;
    readonly path?: string;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  } = {},
): Promise<AsyncDisposable & { readonly router: ReturnType<typeof getRouter> }> {
  await using stack = new AsyncDisposableStack();
  stack.use(fakeTimers({ now: Date.parse(SIDEBAR_ROW_STATES_NOW), toFake: ["Date"] }));
  for (const shelf of ["done", "snoozed", "working"]) {
    localStorage.setItem(`t3code:sidebar:${shelf}-expanded`, "true");
  }
  stack.use(
    installFakeEnvironment(threads, {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      settings: { threadGroupsEnabled: true },
      acceptCommands: true,
      ...(scopes ? { scopes } : {}),
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  stack.defer(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  const draftRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("draft"));
  if (threads.some((thread) => thread.id === "draft")) {
    useComposerDraftStore.getState().setPrompt(draftRef, "Not sent yet");
    stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftRef));
  }
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await vi.waitFor(() => {
    if (sidebarRow(threads.at(-1)!.id) === null) throw new Error("The sidebar has not listed all");
  });
  if (threads.some((thread) => thread.id === "terminal")) {
    await act(() =>
      emitTerminalMetadata({
        type: "upsert",
        terminal: {
          threadId: ThreadId.make("terminal"),
          terminalId: "default",
          cwd: "/repo",
          worktreePath: null,
          status: "running",
          pid: 42,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: true,
          label: "server",
          updatedAt: "2026-03-18T09:01:00.000Z",
        },
      }),
    );
    await act(() =>
      emitServerConfig({
        version: 1,
        type: "hostPressureUpdated",
        payload: {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
          heaviestAgents: [
            {
              threadId: ThreadId.make("pressure"),
              agent: "codex",
              memoryBytes: 1024 ** 3,
              cpuCores: null,
            },
          ],
        },
      }),
    );
  }
  const disposables = stack.move();
  return { router, [Symbol.asyncDispose]: () => disposables.disposeAsync() };
}
