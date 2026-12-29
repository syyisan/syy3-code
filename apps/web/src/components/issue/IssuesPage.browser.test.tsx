import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueDetail,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import type { EnvironmentConnectionSummary } from "@t3tools/client-runtime/state/presentation";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  search: null as Record<string, string> | null,
  listError: null as string | null,
  connection: { phase: "connected", error: null as string | null },
  detailAtom: null as Atom.Atom<AsyncResult.AsyncResult<IssueDetail, Error>> | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        connection: state.connection,
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
      {
        environmentId: "env-2",
        label: "Server",
        connection: { phase: "connected", error: null },
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (input) => state.detailAtom ?? actual.issueEnvironment.detail(input),
    },
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      awaitingFirstAnswer: false,
      error: state.listError,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
      assigneeSearch: [],
    }),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { environmentSummaries } from "~/state/presentation";
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.search = null;
  state.listError = null;
  state.connection = { phase: "connected", error: null };
  state.detailAtom = null;
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

describe("IssuesPage shortcuts", () => {
  it("closes the active issue tab on the right panel close shortcut", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });

  it("copies the open issue link on Cmd/Ctrl+Shift+C with feedback", async () => {
    using setupState = setup();
    const url = "https://github.com/owner/repo/issues/7";
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(writeText).toHaveBeenCalledWith(url);
  });

  it("waits for a machine that connects, unless it failed to before its first answer", async () => {
    using setupState = setup();
    const live = { viewers: {}, trackers: [], errors: [], entries: [], nextCursors: {} };
    const saved = { ...live, saved: true };
    const cases = [
      ["connected", null, live, true],
      ["connecting", null, saved, false],
      ["reconnecting", null, saved, false],
      ["reconnecting", "Down", saved, true],
      ["reconnecting", null, live, false],
      ["reconnecting", "Down", live, false],
      ["error", "Refused", live, true],
      ["offline", null, saved, true],
    ] as const;
    for (const [phase, error, answer, settled] of cases) {
      state.connection = { phase, error };
      setupState.registry.set(answers, [[environmentId, answer]]);
      await using screen = await render(
        <RegistryContext value={setupState.registry}>
          <IssuesPage />
        </RegistryContext>,
      );
      const button = screen.getByRole("button", { name: "Refresh issues" }).element();
      expect(!button.hasAttribute("disabled"), `${phase}, ${error}, ${"saved" in answer}`).toBe(
        settled,
      );
    }
  });

  it("ignores right panel shortcuts while a menu is open", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<IssuesPage />);
    await vi.waitFor(() => expect(panelSurfaces()).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: /^Sort issues:/ }));
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();

    await act(() => {
      for (const init of [
        { key: "b", ctrlKey: true, altKey: true },
        { key: "w", ctrlKey: true },
      ]) {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
        );
      }
    });

    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
          .isOpen,
      ).toBe(true);
      expect(panelSurfaces()).toHaveLength(1);
    });
  });
});

it("does not wait for a machine that is often offline, and does again once it is back", async () => {
  using _setup = setup();
  state.connection = { phase: "reconnecting", error: null };
  const live = { viewers: {}, trackers: [], errors: [], entries: [], nextCursors: {} };
  const summary = (id: string, overrides: Partial<EnvironmentConnectionSummary>) => ({
    environmentId: EnvironmentId.make(id),
    environmentLabel: id,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    isPinned: false,
    connectionState: "connected" as const,
    connectionError: null,
    connectionErrorTraceId: null,
    ...overrides,
  });
  const laptop = summary("env-1", { connectionState: "reconnecting", isExpectedOffline: true });
  for (const [summaries, settled] of [
    [[laptop, summary("env-2", {})], true],
    [[laptop], false],
    // Another machine that lists no issues cannot take its place on this page.
    [[laptop, summary("env-3", {})], false],
    [[summary("env-1", { connectionState: "reconnecting" }), summary("env-2", {})], false],
  ] as const) {
    const registry = AtomRegistry.make({
      initialValues: [[environmentSummaries.environmentsAtom, summaries]],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(answers, [[environmentId, live]]);
    await using screen = await render(
      <RegistryContext value={registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const button = screen.getByRole("button", { name: "Refresh issues" }).element();
    expect(!button.hasAttribute("disabled")).toBe(settled);
  }
});

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

it("reads a continuation again that settles before React renders the published refresh", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const late = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3")))
    .mockResolvedValue(AsyncResult.success(issuePage("6", "Refreshed third page", "new-4")));
  // Hold the first-page notification until the pending command has completed. The
  // registry value is still available synchronously to code applying the response.
  const subscribe = registry.subscribe.bind(registry);
  let deliverRefresh: (() => void) | undefined;
  using _subscription = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, notify, options) =>
      subscribe(
        atom,
        (value) => {
          if (atom === answers) deliverRefresh = () => notify(value);
          else notify(value);
        },
        options,
      ),
    );
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByText("Old second page")).toBeVisible();
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeVisible();
  await act(() => {
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]);
    late.resolve(AsyncResult.success(issuePage("3", "Delayed third page", "old-4")));
  });
  await expect
    .element(screen.getByRole("button", { name: "Loading…", exact: true }))
    .not.toBeInTheDocument();
  expect(deliverRefresh).toBeTypeOf("function");
  await act(() => deliverRefresh?.());

  await expect.element(screen.getByText("Refreshed first page")).toBeVisible();
  expect(screen.getByText("Refreshed second page").element()).toBeVisible();
  expect(screen.getByText("Refreshed third page").element()).toBeVisible();
  expect(screen.getByText("Old first page").query()).toBeNull();
  expect(screen.getByText("Delayed third page").query()).toBeNull();
  expect(state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey])).toEqual([
    "old-2",
    "old-3",
    "new-2",
    "new-3",
  ]);
});

it("shows Load more as loading while a refresh reads the loaded pages again", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const reread = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(reread.promise);
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await loadMore.click();
  await expect.element(screen.getByText("Old second page")).toBeVisible();
  await act(() =>
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]),
  );
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeDisabled();
  await act(() =>
    reread.resolve(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3"))),
  );
  await expect.element(loadMore).toBeEnabled();
  await expect.element(screen.getByText("Refreshed second page")).toBeVisible();
});

describe("IssuesPage selection", () => {
  it("prefetches a focused issue without rendering the page when the detail loads", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    const list = issuePage("7", "First issue", "next");
    setupState.registry.set(answers, [[environmentId, list]]);
    const detailAtom = Atom.make<AsyncResult.AsyncResult<IssueDetail, Error>>(
      AsyncResult.initial(true),
    );
    state.detailAtom = detailAtom;
    const onRender = vi.fn();
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <Profiler id="issues-page" onRender={onRender}>
          <IssuesPage />
        </Profiler>
      </RegistryContext>,
    );
    using _timers = fakeTimers();
    const row = screen.getByRole("button", { name: /First issue/ }).element() as HTMLButtonElement;
    await act(() => row.focus());
    await act(() => vi.advanceTimersByTime(150));
    expect(setupState.registry.getNodes().has(detailAtom)).toBe(true);

    const beforeAnswer = onRender.mock.calls.length;
    const detail = { ...list.entries[0]!, comments: [], events: [] } as unknown as IssueDetail;
    await act(() => setupState.registry.set(detailAtom, AsyncResult.success(detail)));
    expect(onRender).toHaveBeenCalledTimes(beforeAnswer);
  });

  it("groups the digits of a row's comment count", async () => {
    using setupState = setup();
    const page = issuePage("7", "Busy issue", "next");
    setupState.registry.set(answers, [
      [environmentId, { ...page, entries: [{ ...page.entries[0]!, commentCount: 1234 }] }],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("1,234", { exact: true })).toBeVisible();
  });

  it("names issues, not pull requests, when the issue list cannot load", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    state.listError = "The server could not be reached.";
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("Could not load issues")).toBeVisible();
    expect(screen.container.textContent).not.toContain("pull requests");
    expect(
      screen.container.querySelector('[data-slot="empty-media"] svg.lucide-circle-dot'),
    ).not.toBeNull();
  });

  it("marks the linked row current when the link omits the public host", async () => {
    using setupState = setup();
    const page = issuePage("7", "Public issue", "next");
    const enterprise = issuePage("7", "Enterprise issue", "next");
    const entry = enterprise.entries[0]!;
    const enterpriseEntry = {
      ...entry,
      host: "ghe.example.com",
      url: "https://ghe.example.com/owner/repo/issues/7",
      projectId: ProjectId.make("project-2"),
    };
    const tracker = { ...enterprise.trackers[0]!, host: "ghe.example.com" };
    setupState.registry.set(answers, [
      [
        environmentId,
        {
          ...page,
          trackers: [...page.trackers, tracker],
          entries: [...page.entries, enterpriseEntry],
        },
      ],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect
      .element(screen.getByRole("button", { name: /Public issue/ }))
      .toHaveAttribute("aria-current", "true");
    await expect
      .element(screen.getByRole("button", { name: /Enterprise issue/ }))
      .not.toHaveAttribute("aria-current");
  });

  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() => (row.element() as HTMLButtonElement).click());
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });

  it("does not add a history entry for every character typed into the search", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    state.search = selectedIssue;
    await using screen = await render(ui());
    const input = screen.getByRole("searchbox", { name: "Search issues" });

    for (const q of ["a", "ab", "abc"]) {
      await input.fill(q);
      state.search = { ...selectedIssue, q };
      await screen.rerender(ui());
    }

    const edits = state.navigate.mock.calls.map(([options]) => options);
    expect(edits.at(-1)?.search).toMatchObject({ q: "abc", key: "7" });
    expect(edits.filter((options) => options.replace !== true).length).toBeLessThanOrEqual(1);
  });

  it("focuses the Projects search input when opened from the keyboard", async () => {
    const onHiddenProjects = vi.fn();
    const Icon = () => null;
    const projects = Array.from({ length: 9 }, (_, index) => ({
      id: ProjectId.make(`project-${index + 1}`),
      environmentId,
      title: `proj-${index + 1}`,
      workspaceRoot: `/work/proj-${index + 1}`,
    }));
    await using screen = await render(
      <IssueFiltersMenu
        state="open"
        stateOptions={[{ value: "open", label: "Open", Icon }]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[{ value: "all", label: "All", Icon }]}
        onInvolvement={() => {}}
        scopes={[]}
        labels={[]}
        onLabels={() => {}}
        assignee={undefined}
        onAssignee={() => {}}
        projects={projects}
        hiddenProjects={new Set()}
        onHiddenProjects={onHiddenProjects}
      />,
      { router: false },
    );

    const filtersButton = screen.getByRole("button", { name: "Filters" });
    filtersButton.element().focus();
    await userEvent.keyboard("{Enter}");

    const projectsTrigger = page.getByRole("menuitem", { name: /Projects/ });
    await expect.element(projectsTrigger).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(projectsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");

    const projectsSearch = page.getByPlaceholder("Search projects");
    await expect.element(projectsSearch).toHaveFocus();
    await userEvent.keyboard("proj-9");
    await expect.element(projectsSearch).toHaveValue("proj-9");
    await expect.element(page.getByRole("menuitemcheckbox", { name: /proj-9/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /proj-1/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onHiddenProjects).toHaveBeenLastCalledWith([
      [environmentId, ProjectId.make("project-9")],
    ]);

    await userEvent.keyboard("{Escape}");
    await expect.element(projectsTrigger).toHaveFocus();
  });
});

describe("IssueFiltersMenu keyboard focus", () => {
  it("focuses the Labels and Assignee search inputs when opened from the keyboard", async () => {
    const onLabels = vi.fn();
    const onAssignee = vi.fn();
    const Icon = () => null;
    await using screen = await render(
      <IssueFiltersMenu
        state="open"
        stateOptions={[{ value: "open", label: "Open", Icon }]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[{ value: "all", label: "All", Icon }]}
        onInvolvement={() => {}}
        scopes={[]}
        labels={[]}
        onLabels={onLabels}
        assignee={undefined}
        onAssignee={onAssignee}
        projects={[]}
        hiddenProjects={new Set()}
        onHiddenProjects={() => {}}
      />,
      { router: false },
    );

    const filtersButton = screen.getByRole("button", { name: "Filters" });
    filtersButton.element().focus();
    await userEvent.keyboard("{Enter}");

    const labelsTrigger = page.getByRole("menuitem", { name: /Labels/ });
    const assigneeTrigger = page.getByRole("menuitem", { name: /Assignee/ });
    await expect.element(labelsTrigger).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(labelsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");

    const labelsSearch = page.getByPlaceholder("Search labels");
    await expect.element(labelsSearch).toHaveFocus();
    await userEvent.keyboard("docs");
    await expect.element(page.getByRole("menuitemcheckbox", { name: /docs/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /bug/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onLabels).toHaveBeenLastCalledWith(["docs"]);
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(labelsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{Enter}");

    const assigneeSearch = page.getByPlaceholder("Search people");
    await expect.element(assigneeSearch).toHaveFocus();
    await userEvent.keyboard("jul");
    await expect.element(page.getByRole("menuitemradio", { name: /julius/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: /alice/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onAssignee).toHaveBeenLastCalledWith("julius");
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(assigneeTrigger).toHaveFocus();
  });
});
