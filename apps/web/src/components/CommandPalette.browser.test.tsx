import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import { type EditorId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import { isMacPlatform } from "../lib/utils";
import type { Project, Thread } from "../types";
import type { RemoteOpenState } from "../remoteOpen";
import { RemoteOpenSetupDialogHost } from "./chat/RemoteOpenSetup";
import { CommandPalette } from "./CommandPalette";
import { type CommandPaletteActionItem, filterCommandPaletteGroups } from "./CommandPalette.logic";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
  remoteOpen: { mode: "local-exec" } as RemoteOpenState,
  remoteEditors: ["vscode"] as readonly EditorId[],
  threadActions: undefined as CommandPaletteActionItem[] | undefined,
}));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("../remoteOpen", async (original) => ({
  ...(await original<typeof import("../remoteOpen")>()),
  useRemoteOpenState: () => entities.remoteOpen,
  useRemoteCapableEditors: () => entities.remoteEditors,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig([
    ...THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
    { key: "mod+alt+s", command: "thread.settle" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("./CommandPaletteThreadActions", async (original) => {
  const actual = await original<typeof import("./CommandPaletteThreadActions")>();
  return {
    ...actual,
    useCommandPaletteThreadActions: (
      input: Parameters<typeof actual.useCommandPaletteThreadActions>[0],
    ) => entities.threadActions ?? actual.useCommandPaletteThreadActions(input),
  };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readListedThreadShells: () => filterSearchableThreads(entities.threads),
  readVisibleThreadShells: () => entities.threads,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
  entities.remoteOpen = state.remoteOpen ?? { mode: "local-exec" };
  entities.remoteEditors = ["vscode"];
  entities.threadActions = state.threadActions;
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
  it("offers the SSH setup guide only once the host confirms it has no route", async () => {
    const activeThread = makeThreadFixture({
      environmentId: EnvironmentId.make("remote"),
      id: ThreadId.make("remote-thread"),
    });
    setup({
      activeThread,
      remoteOpen: { mode: "remote-unavailable", confirmed: false, reasons: [] },
    });
    await using screen = await render(
      <CommandPalette>
        <RemoteOpenSetupDialogHost />
      </CommandPalette>,
    );
    const setupRow = page.getByRole("option", { name: /Set up SSH to open in your editor/ });
    openCommandPalette({ query: "sshd" });
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveValue("sshd");
    await expect.element(setupRow).not.toBeInTheDocument();

    entities.remoteOpen = {
      mode: "remote-unavailable",
      confirmed: true,
      reasons: ["sshd-not-listening"],
    };
    await screen.rerender(
      <CommandPalette>
        <RemoteOpenSetupDialogHost />
      </CommandPalette>,
    );
    await setupRow.click();
    await expect
      .element(page.getByRole("heading", { name: "Set up SSH for this machine" }))
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          "No SSH server is listening on port 22 at an address other computers can reach.",
        ),
      )
      .toBeVisible();
  });

  it("offers no SSH setup on a phone or tablet, which has no editor to set up", async () => {
    setup({
      activeThread: makeThreadFixture({
        environmentId: EnvironmentId.make("remote"),
        id: ThreadId.make("remote-thread"),
      }),
      remoteOpen: { mode: "remote-unavailable", confirmed: true, reasons: [] },
    });
    entities.remoteEditors = [];
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "sshd" });
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveValue("sshd");
    await expect
      .element(page.getByRole("option", { name: /Set up SSH to open in your editor/ }))
      .not.toBeInTheDocument();
  });

  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("shows the first submenu row as active, and one ArrowDown reaches the second", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    const first = page.getByRole("option").first();
    await expect.element(first).toBeVisible();
    await expect.element(first).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("option").nth(1)).toHaveAttribute("data-active");
    await expect.element(first).not.toHaveAttribute("data-active");
    await first.hover();
    await expect.element(first).toHaveAttribute("data-active");
  });

  it("highlights the first row after typing, and one ArrowDown reaches the second", async () => {
    setup({ threads: makeSearchableThreads(3) });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "alpha");
    const rows = page.getByRole("option", { name: /alpha/ });
    await expect.element(rows.nth(1)).toBeVisible();
    await expect.element(rows.first()).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
  });

  it("keeps a thread link in reach when the thread has a pull request, on one line", async () => {
    const environmentId = EnvironmentId.make("local");
    setup({
      projects: [makeProject("Acme")],
      activeThread: makeThreadFixture({
        environmentId,
        id: ThreadId.make("linked"),
        projectId: ProjectId.make("Acme"),
        title: "検索の並び順",
        linkedPullRequest: {
          projectId: ProjectId.make("Acme"),
          repository: "acme/app",
          number: 7,
          url: "https://github.com/acme/app/pull/7",
        },
      }),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "copy" });
    await expect.element(page.getByRole("option", { name: /^Copy PR link/ })).toBeVisible();
    const row = page.getByRole("option", { name: /^Copy thread/ });
    await expect.element(row).toBeVisible();
    const title = row.getByText("Copy thread", { exact: true }).element().getBoundingClientRect();
    const detail = row.getByText("検索の並び順").element().getBoundingClientRect();
    expect(detail.top).toBeLessThan(title.bottom);
    expect(detail.left).toBeGreaterThanOrEqual(title.right);
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: { environmentId, threadId: parentId, title: "Parent" },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("starts a thread in an open copy when the current project's copy is archived", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example/acme",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/acme.git",
      },
    };
    const archived = {
      ...makeProject("acme"),
      repositoryIdentity,
      archivedAt: "2026-03-02T00:00:00.000Z",
    };
    const open = {
      ...makeProject("acme"),
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    };
    setup({
      projects: [archived, open],
      activeThread: makeThreadFixture({
        environmentId: archived.environmentId,
        projectId: archived.id,
      }),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await page.getByRole("option", { name: /acme/i }).click();

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: open.environmentId,
        projectId: open.id,
      }),
    );
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("runs a listed thread action from its shortcut", async () => {
    const run = vi.fn(async () => undefined);
    setup({
      activeThread: makeThreadFixture({
        environmentId: EnvironmentId.make("local"),
        id: ThreadId.make("open-thread"),
      }),
      threadActions: [
        {
          kind: "action",
          value: "thread-action:settle",
          searchTerms: [],
          title: "Settle",
          icon: null,
          shortcutCommand: "thread.settle",
          run,
        },
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "> settle" });
    await expect.element(page.getByRole("option", { name: /^Settle/ })).toBeVisible();
    await userEvent.keyboard("{ControlOrMeta>}{Alt>}s{/Alt}{/ControlOrMeta}");
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("leaves a submenu only on a fresh, unmodified Backspace", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const rootInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(rootInput).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toHaveFocus();

    for (const init of [
      { repeat: true },
      { ctrlKey: true },
      { isComposing: true },
    ] satisfies ReadonlyArray<KeyboardEventInit>) {
      const event = new KeyboardEvent("keydown", {
        key: "Backspace",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      await act(() => submenuInput.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(submenuInput).toBeVisible();
    }

    await userEvent.keyboard("{Backspace}");
    await expect.element(rootInput).toHaveFocus();
  });

  it("steps back from a submenu on Escape, then closes on the next press", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();
  });

  it("ignores repeated Escape keydowns after stepping back from file search", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const palette = page.getByTestId("command-palette");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await act(() => {
      dispatchCommandPalette({
        _tag: "OpenChildSearch",
        mode: "files",
        context: { query: "", linkedThreadSearch: null },
      });
    });
    await expect.element(palette).toHaveAttribute("data-palette-mode", "files");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();

    await act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(useCommandPaletteStore.getState().open).toBe(true);
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).not.toBeInTheDocument();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = vi.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown>15/}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = oldRow.element();

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeInTheDocument();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });

  it("a numbered shortcut before the rows follow the text picks from the new rows", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ open: "new-thread-in" });
    await expect.element(page.getByRole("option", { name: /Beta/ })).toBeVisible();

    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, "Beta");
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const mac = isMacPlatform(navigator.platform);
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "1",
        code: "Digit1",
        ctrlKey: !mac,
        metaKey: mac,
        bubbles: true,
        cancelable: true,
      }),
    );

    await vi.waitFor(() => expect(entities.handleNewThread).toHaveBeenCalledOnce());
    expect(JSON.stringify(entities.handleNewThread.mock.calls[0])).toContain("Beta");
  });
});
