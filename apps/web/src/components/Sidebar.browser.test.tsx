import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { settleAndAdvance } from "../settleAndAdvance";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentStampsActiveOrder,
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
} from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider, useSidebar } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

// The draft store persists, so drafts left by earlier test files in the same run show up here.
function withCleanDraftStore() {
  const previous = useComposerDraftStore.getState();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return () => useComposerDraftStore.setState(previous, true);
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await expect.element(screen.getByText("No threads yet")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

it("keeps the project filter when the opened thread's environment is hidden", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  const [group] = buildSidebarProjectSnapshots({
    projects: [remote],
    settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    primaryEnvironmentId: null,
    resolveEnvironmentLabel: () => null,
  });
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [group!.projectKey],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  const hidden = threadShell(local.id, 0);
  const hiddenRef = scopeThreadRef(hidden.environmentId, hidden.id);
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    hidden,
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: hiddenRef });
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());

  const key = scopedThreadKey(hiddenRef);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: key, pendingKey: key }} />
    </SidebarProvider>,
  );
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([group!.projectKey]);
});

it("counts hidden threads that need the user on the filter button", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [remote.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  const hidden = (index: number, state: Partial<EnvironmentThreadShell>) => ({
    ...threadShell(remote.id, index),
    environmentId: remote.environmentId,
    ...state,
  });
  // The visible approval already shows on its own row.
  const visible = { ...threadShell(local.id, 0), hasPendingApprovals: true };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    visible,
    hidden(1, { hasPendingApprovals: true }),
    hidden(2, { hasPendingUserInput: true }),
    hidden(3, {}),
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  await using screen = await render(sidebar());
  const button = screen.getByRole("combobox", {
    name: "Projects · Laptop · 2 hidden threads need you",
  });
  await expect.element(button).toHaveTextContent("2");

  vi.mocked(useQuietThreadShells).mockReturnValue([visible, hidden(3, {})]);
  await screen.rerender(sidebar());
  await expect
    .element(screen.getByRole("combobox", { name: "Projects · Laptop", exact: true }))
    .toHaveTextContent("");
});

it("keeps a project moved under the environment filter in place once the filter is cleared", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  const previousSettings = getClientSettings();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...previousSettings,
    boringSidebarEnabled: true,
    sidebarProjectSortOrder: "manual",
  });
  const local = ["A", "B", "C"].map((name) => project(name));
  const hidden = { ...project("D"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [hidden.environmentId],
    projectOrder: [],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local[0]!.environmentId, label: "Laptop" },
    { environmentId: hidden.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([hidden, ...local]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    ...local.map((item, index) => threadShell(item.id, index)),
    { ...threadShell(hidden.id, 9), environmentId: hidden.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  await using _screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const folders = () =>
    [...document.querySelectorAll<HTMLElement>("[data-project-folder]")].map(
      (folder) => /[ABCD]/.exec(folder.textContent)?.[0],
    );
  await vi.waitFor(() => expect(folders()).toEqual(["A", "B", "C"]));
  const folder = (index: number) =>
    document.querySelectorAll<HTMLElement>("[data-project-folder]")[index]!;
  const dataTransfer = new DataTransfer();
  const fire = (target: HTMLElement, type: string) =>
    act(() =>
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer })),
    );
  const last = folder(2);
  await fire(folder(0), "dragstart");
  await fire(last, "dragover");
  await fire(last, "drop");
  await vi.waitFor(() => expect(folders()).toEqual(["B", "C", "A"]));

  await act(() => useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [] }));
  await vi.waitFor(() => expect(folders()).toEqual(["D", "B", "C", "A"]));
});

it("keeps unrelated projects filtered out when a thread outside the filter opens", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [filtered, opened, unrelated] = [project("web"), project("api"), project("docs")];
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [`local:${filtered.workspaceRoot}`],
    sidebarExcludedEnvironmentIds: [],
  });
  const openedThread = threadShell(opened.id, 1);
  vi.mocked(useProjects).mockReturnValue([filtered, opened, unrelated]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(filtered.id, 0),
    openedThread,
    threadShell(unrelated.id, 2),
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());
  const routeReveal = { observedKey: null, pendingKey: null };
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={routeReveal} />
    </SidebarProvider>
  );

  await using screen = await render(sidebar());
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(openedThread.environmentId, openedThread.id),
  });
  await screen.rerender(sidebar());
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).not.toEqual([]);
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
});

it("names the project filter and clears it with one click or key", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [web, api, docs] = [project("web"), project("api"), project("docs")];
  const filterTo = (...projects: (typeof web)[]) =>
    act(() =>
      useUiStateStore.setState({
        sidebarProjectScopeKeys: projects.map(({ workspaceRoot }) => `local:${workspaceRoot}`),
        sidebarExcludedEnvironmentIds: [],
      }),
    );
  vi.mocked(useProjects).mockReturnValue([web, api, docs]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(web.id, 0),
    threadShell(api.id, 1),
    threadShell(docs.id, 2),
  ]);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  await filterTo(web, api);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const clear = screen.getByRole("button", { name: /^Show all projects/ });
  await expect.element(clear).toHaveAccessibleName("Show all projects api, web");

  await clear.click();
  await expect.element(clear).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);

  // The key press removes the focused button, so focus goes to the filter menu.
  await filterTo(docs);
  await expect.element(clear).toHaveAccessibleName("Show all projects docs");
  clear.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("combobox", { name: "Projects", exact: true }))
    .toHaveFocus();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    using stack = new DisposableStack();
    stack.defer(withCleanDraftStore());
    const initial = useComposerDraftStore.getState();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    stack.defer(withCleanDraftStore());
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project");
    await expect.element(page.getByRole("option", { name: "project-000" })).toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "Add project" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "All projects" }))
      .not.toBeInTheDocument();
    await userEvent.type(searchInput, "-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched()).toBe(0);

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread order with the Working section on", () => {
  it("drops an Active thread where it is released, and puts it back in time order", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true });

    const activeProject = project("active");
    const { environmentId } = activeProject;
    let shells: ReadonlyArray<EnvironmentThreadShell> = [0, 1, 2, 3].map((index) => ({
      ...threadShell(activeProject.id, index),
      createdAt: `2026-01-0${9 - index}T00:00:00.000Z`,
    }));
    const listeners = new Set<() => void>();
    const reorder = vi
      .fn()
      .mockImplementation(
        async ({ input }: { input: { threadId: string; orderKey: string | null } }) => {
          shells = shells.map((thread) =>
            thread.id === input.threadId
              ? {
                  ...thread,
                  activeOrderKey: input.orderKey,
                  activeOrderAt: input.orderKey === null ? null : new Date().toISOString(),
                }
              : thread,
          );
          for (const listener of listeners) listener();
          return AsyncResult.success(undefined);
        },
      );
    const show = vi.fn().mockResolvedValue("reset-position");
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => shells,
      ),
    );
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(readEnvironmentStampsActiveOrder).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(reorder);
    stack.defer(() => {
      vi.mocked(readLocalApi).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useConnectedEnvironmentIds).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(readEnvironmentStampsActiveOrder).mockReset();
      vi.mocked(useEnvironmentScope).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const listed = () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map(
        (row) => /Thread \d/.exec(row.textContent)?.[0],
      );
    await vi.waitFor(() =>
      expect(listed()).toEqual(["Thread 0", "Thread 1", "Thread 2", "Thread 3"]),
    );
    await userEvent.dragAndDrop(
      screen.getByText("Thread 3").first(),
      screen.getByText("Thread 1").first(),
    );

    await vi.waitFor(() =>
      expect(listed()).toEqual(["Thread 0", "Thread 3", "Thread 1", "Thread 2"]),
    );
    expect(reorder).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId: "thread-3", orderKey: expect.any(String) },
    });

    await userEvent.click(screen.getByText("Thread 1").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    const offersReset = () =>
      show.mock.lastCall![0].some((item: { id: string }) => item.id === "reset-position");
    expect(offersReset()).toBe(false);
    await userEvent.click(screen.getByText("Thread 3").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(offersReset()).toBe(true);
    await vi.waitFor(() =>
      expect(listed()).toEqual(["Thread 0", "Thread 1", "Thread 2", "Thread 3"]),
    );
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settle and advance", () => {
  it("advances from the parent row when settling an open linked delegated task", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const local = project("local-work");
    const linked = { ...project("linked-work"), environmentId: EnvironmentId.make("linked") };
    const first = { ...threadShell(local.id, 0), activeOrderKey: "aa" };
    const parent = { ...threadShell(local.id, 1), activeOrderKey: "ba" };
    const next = { ...threadShell(local.id, 2), activeOrderKey: "ca" };
    const parentRef = scopeThreadRef(parent.environmentId, parent.id);
    const child = makeThreadFixture({
      environmentId: linked.environmentId,
      projectId: linked.id,
      id: ThreadId.make("delegated-task"),
      delegatedFrom: { ...parentRef, title: parent.title },
    });
    const childRef = scopeThreadRef(child.environmentId, child.id);
    stack.defer(() => ThreadUndo.invalidate("settle", scopedThreadKey(childRef)));

    vi.mocked(useProjects).mockReturnValue([local, linked]);
    vi.mocked(useQuietThreadShells).mockReturnValue([first, parent, next, child]);
    vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set([threadKey(childRef)]));
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    let childShell = child;
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      scopedThreadKey(ref) === scopedThreadKey(childRef)
        ? childShell
        : ([first, parent, next].find((thread) => thread.id === ref.threadId) ?? null),
    );
    const settle = vi.fn().mockImplementation(() => {
      childShell = { ...child, settledOverride: "settled", settledAt: child.createdAt };
      return Promise.resolve(AsyncResult.success(undefined));
    });
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useDelegatedUnderParent).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(readThreadShell).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: [`/${linked.environmentId}/${child.id}`] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      // The sidebar reads the thread params from this router.
      router: false,
    });
    const row = (ref: ScopedThreadRef) =>
      screen.container.querySelector(`[data-sidebar-row="${scopedThreadKey(ref)}"]`);
    expect(row(parentRef)).toHaveAttribute("aria-current", "page");
    expect(row(childRef)).toBeNull();

    await act(() => expect(settleAndAdvance(childRef)).toBe(true));

    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: linked.environmentId,
      input: { threadId: child.id },
    });
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${local.environmentId}/${next.id}`),
    );
  });

  it.each([
    { change: "deleted", apply: () => [] },
    {
      change: "settled",
      apply: (thread: EnvironmentThreadShell) => [
        { ...thread, settledOverride: "settled" as const, settledAt: thread.createdAt },
      ],
    },
  ])("skips a next thread $change elsewhere while the settle was pending", async ({ apply }) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const local = project("local-work");
    const current = { ...threadShell(local.id, 0), activeOrderKey: "aa" };
    const changed = { ...threadShell(local.id, 1), activeOrderKey: "ba" };
    const remaining = { ...threadShell(local.id, 2), activeOrderKey: "ca" };
    const currentRef = scopeThreadRef(current.environmentId, current.id);
    stack.defer(() => ThreadUndo.invalidate("settle", scopedThreadKey(currentRef)));

    let shells: ReadonlyArray<EnvironmentThreadShell> = [current, changed, remaining];
    const shellListeners = new Set<() => void>();
    vi.mocked(useProjects).mockReturnValue([local]);
    vi.mocked(useQuietThreadShells).mockImplementation(() =>
      useSyncExternalStore(
        (listener) => {
          shellListeners.add(listener);
          return () => shellListeners.delete(listener);
        },
        () => shells,
      ),
    );
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    let currentShell = current;
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      scopedThreadKey(ref) === scopedThreadKey(currentRef)
        ? currentShell
        : (shells.find((thread) => thread.id === ref.threadId) ?? null),
    );
    const settled = Promise.withResolvers<void>();
    const settle = vi.fn().mockImplementation(async () => {
      await settled.promise;
      currentShell = { ...current, settledOverride: "settled", settledAt: current.createdAt };
      return AsyncResult.success(undefined);
    });
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(readThreadShell).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: [`/${local.environmentId}/${current.id}`] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      // The sidebar reads the thread params from this router.
      router: false,
    });
    const row = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector(
        `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}"]`,
      );
    expect(row(current)).toHaveAttribute("aria-current", "page");

    await act(() => expect(settleAndAdvance(currentRef)).toBe(true));
    expect(settle).toHaveBeenCalledOnce();
    await act(() => {
      shells = [current, ...apply(changed), remaining];
      for (const listener of shellListeners) listener();
    });
    await act(() => settled.resolve());

    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${local.environmentId}/${remaining.id}`),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

async function usePhoneViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("sidebar thread menu on a phone", () => {
  it("closes the sheet when New thread on branch starts the thread", async () => {
    await using _viewport = await usePhoneViewport();
    const activeProject = project("active");
    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make("thread-branch"),
      projectId: activeProject.id,
      title: "Branch thread",
      branch: "feature/login",
    });
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue("new-thread-on-branch");
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Branch thread").first(), { button: "right" });
    await vi.waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
    expect(startThread.mock.lastCall?.[1]).toMatchObject({ branch: "feature/login" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });

  it("closes the sheet when Add project opens the picker, as New thread does", async () => {
    await using _viewport = await usePhoneViewport();
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await userEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });
});

describe("sidebar selection menu", () => {
  it("counts only the selected threads Settle will settle", async () => {
    const activeProject = project("active");
    const activeThread = threadShell(activeProject.id, 0);
    const settledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-1"),
      title: "Thread 1",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const settledRef = { environmentId: activeProject.environmentId, threadId: settledThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: settledRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: settledRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    selection.toggleThread(
      scopedThreadKey(scopeThreadRef(activeProject.environmentId, activeThread.id)),
    );
    selection.toggleThread(scopedThreadKey(settledRef));
    await userEvent.click(screen.getByText("Thread 0").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const settleItem = show.mock.lastCall?.[0].find((item: { id: string }) => item.id === "settle");
    expect(settleItem?.label).toBe("Settle (1)");
    selection.clearSelection();
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });

  // regression: upstream `55393` one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(5);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(30);
  });
});

describe("sidebar settled placement", () => {
  // regression (upstream issue `57384`): a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });
});

describe("sidebar thread group collapse", () => {
  // regression (upstream 51884): toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("sidebar snooze button", () => {
  it("keeps focus and opens from the keyboard on a row that was never hovered", async () => {
    const proj = project("t3code");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make("thread"),
        projectId: proj.id,
      }),
    ]);
    await using _screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const snoozeButton = page.getByRole("button", { name: "Snooze thread", includeHidden: true });
    await expect.element(snoozeButton).toBeInTheDocument();
    await act(() => (snoozeButton.element() as HTMLElement).focus());
    await expect.element(snoozeButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menuitem", { name: "Custom…" })).toBeVisible();
  });

  it("hides for every newly sent message, not only the first", async () => {
    const proj = project("t3code");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    const sidebar = (latestUserMessageAt: string | null) => {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        makeThreadFixture({
          environmentId: proj.environmentId,
          id: ThreadId.make("thread"),
          projectId: proj.id,
          latestUserMessageAt,
        }),
      ]);
      return (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
    };
    const snoozeButton = page.getByRole("button", { name: "Snooze thread", includeHidden: true });

    await using screen = await render(sidebar(null));
    await expect.element(snoozeButton).toBeInTheDocument();
    using _timers = fakeTimers();

    for (const sentAt of ["2026-03-18T09:01:00.000Z", "2026-03-18T09:10:00.000Z"]) {
      vi.setSystemTime(new Date(sentAt));
      await screen.rerender(sidebar(sentAt));
      await expect.element(snoozeButton).not.toBeInTheDocument();
    }
  });
});

describe("sidebar thread group nesting", () => {
  it("indents launched threads under their launcher, in the order the arrow keys follow", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const proj = project("t3code");
    const group = { id: "nested", name: "Nested" };
    const ref = (id: string) => ({
      environmentId: proj.environmentId,
      threadId: ThreadId.make(id),
    });
    const thread = (id: string, hour: number, launcher?: string) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        createdAt: `2026-01-01T0${hour}:00:00.000Z`,
        group,
        launchedFrom: launcher === undefined ? null : ref(launcher),
      });
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("main", 1),
      thread("other", 2),
      thread("sub", 3, "main"),
      thread("grandchild", 4, "sub"),
      thread("orphan", 5, "gone"),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-52 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const rows = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-row-folder"]'),
    ];
    const names = ["main", "sub", "grandchild", "other", "orphan"];
    expect(rows.map((row) => row.dataset.sidebarRow)).toEqual(
      names.map((id) => scopedThreadKey(scopeThreadRef(proj.environmentId, ThreadId.make(id)))),
    );
    const [main, sub, grandchild, other, orphan] = rows.map(
      (row) => row.getBoundingClientRect().left,
    );
    expect(sub).toBeGreaterThan(main!);
    expect(grandchild).toBeGreaterThan(sub!);
    expect([other, orphan]).toEqual([main, main]);

    rows[0]!.focus();
    for (const row of rows.slice(1)) {
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(row);
    }
  });
});

describe("sidebar thread groups in project folders", () => {
  it("lists an active group that spans projects with its heading above the folders", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

    const api = project("api");
    const web = project("web");
    const group = { id: "release", name: "Release" };
    const thread = (id: string, proj: Project, grouped: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        ...(grouped ? { group } : {}),
      });

    vi.mocked(useProjects).mockReturnValue([api, web]);
    const showThreads = (grouped: ReadonlySet<string>) =>
      vi
        .mocked(useQuietThreadShells)
        .mockReturnValue([
          thread("api-grouped", api, grouped.has("api-grouped")),
          thread("web-grouped", web, grouped.has("web-grouped")),
          thread("web-loose", web, grouped.has("web-loose")),
        ]);
    showThreads(new Set(["api-grouped", "web-grouped"]));
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([api.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: api.environmentId, projectId: api.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    const tree = () => (
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>
    );
    await using screen = await render(tree());
    const text = () => screen.container.textContent ?? "";
    // Every row shows once, whether it sits in the group block or in its folder.
    const expectEachRowOnce = () => {
      for (const title of ["api-grouped", "web-grouped", "web-loose"]) {
        expect(text().split(title).length - 1, title).toBe(1);
      }
    };

    const heading = screen.container.querySelector<HTMLButtonElement>(
      'button[data-sidebar-row="group:active:release"]',
    );
    await expect.element(heading!).toHaveAttribute("aria-expanded", "true");
    expectEachRowOnce();
    // The group lists above the project folders, and its threads leave their folders.
    expect(text().indexOf("Release")).toBeLessThan(text().indexOf("web-loose"));

    // Joining and leaving the group without any thread moving in the list.
    showThreads(new Set(["api-grouped", "web-grouped", "web-loose"]));
    await screen.rerender(tree());
    expectEachRowOnce();
    showThreads(new Set(["web-grouped", "web-loose"]));
    await screen.rerender(tree());
    expectEachRowOnce();
    expect(text().indexOf("web-loose")).toBeLessThan(text().indexOf("api-grouped"));
    showThreads(new Set(["api-grouped", "web-grouped"]));
    await screen.rerender(tree());
    expectEachRowOnce();
  });
});

describe("sidebar project labels for older records", () => {
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps names on pinned and unpinned threads when grouping by %s",
    async (mode) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarProjectGroupingMode: mode,
      });
      const older = { ...project("older"), title: "Desktop", workspaceRoot: "/projects/Desktop" };
      const newer = {
        ...older,
        id: ProjectId.make("newer"),
        updatedAt: "2026-01-02T00:00:00.000Z",
      };
      const pinned = {
        ...threadShell(older.id, 0),
        pinnedAt: "2026-01-03T00:00:00.000Z",
      };
      const unpinned = threadShell(older.id, 1);
      const current = threadShell(newer.id, 2);
      const threadRef = scopeThreadRef(older.environmentId, unpinned.id);
      vi.mocked(useProjects).mockReturnValue([older, newer]);
      vi.mocked(useQuietThreadShells).mockReturnValue([pinned, unpinned, current]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: scopeProjectRef(newer.environmentId, newer.id),
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn(),
        routeDraftId: null,
        routeThreadRef: threadRef,
      });

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      for (const thread of [pinned, unpinned, current]) {
        const row = screen.getByRole("button", { name: new RegExp(thread.title) });
        await expect.element(row.getByText("Desktop", { exact: true })).toBeInTheDocument();
      }
    },
  );
});

describe("sidebar thread project name", () => {
  // regression (upstream issue 57096): a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});
