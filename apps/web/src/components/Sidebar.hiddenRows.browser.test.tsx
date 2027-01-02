import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../index.css";
import { act, render } from "../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { readLocalApi } from "../localApi";
import {
  readEnvironmentServerConfigLoaded,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
} from "../state/entities";
import { useConnectedEnvironmentIds } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { makeThreadFixture } from "../test-fixtures";
import { useThreadSelectionStore } from "../threadSelectionStore";
import type { Project } from "../types";
import { THREAD_CONTEXT_DROP_EVENT, threadContextDropTargetProps } from "./chat/threadContextDrag";
import Sidebar from "./Sidebar";
import { Sidebar as SidebarFrame, SidebarProvider, SidebarTrigger } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const project: Project = {
  id: ProjectId.make("active"),
  environmentId,
  title: "active",
  workspaceRoot: "/projects/active",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const thread = (
  name: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell => ({
  ...makeThreadFixture({
    environmentId,
    id: ThreadId.make(name),
    projectId: project.id,
    title: name,
  }),
  ...overrides,
});
const runningRuntime: EnvironmentThreadShell["runtime"] = {
  status: "running",
  activeRunId: RunId.make("run-active"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-01-01T00:05:00.000Z",
};
const grouped = { group: { id: "group-1", name: "Batch" } } as Partial<EnvironmentThreadShell>;
const keyOf = (shell: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));

async function mountSidebar(initial: readonly EnvironmentThreadShell[], narrow = false) {
  await using stack = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  await page.viewport(narrow ? 390 : 1200, 900);
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  const settings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(settings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });
  const command = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  const show = vi.fn().mockResolvedValue(null);
  vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
  vi.mocked(useProjects).mockReturnValue([project]);
  vi.mocked(useQuietThreadShells).mockReturnValue([...initial]);
  vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useOrchestrationCommand).mockReturnValue(command);
  stack.defer(() => {
    for (const mock of [
      readLocalApi,
      useProjects,
      useQuietThreadShells,
      useServerConfigEnvironmentIds,
      useConnectedEnvironmentIds,
      readEnvironmentServerConfigLoaded,
      readEnvironmentScope,
      useEnvironmentScope,
      useThreadRouteTarget,
      useOrchestrationCommand,
    ])
      vi.mocked(mock).mockReset();
    useThreadSelectionStore.getState().clearSelection();
    localStorage.removeItem("t3code:sidebar:collapsed-groups");
    localStorage.removeItem("t3code:sidebar:settled-shelf-expanded");
  });
  const tree = () => {
    const list = <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />;
    return (
      <SidebarProvider>
        {narrow ? (
          <>
            <SidebarFrame>{list}</SidebarFrame>
            <SidebarTrigger />
          </>
        ) : (
          <div style={{ width: 300 }}>{list}</div>
        )}
        <div
          {...threadContextDropTargetProps()}
          data-testid="composer"
          style={{ position: "fixed", right: 0, top: 0, width: 200, height: 200 }}
        />
      </SidebarProvider>
    );
  };
  const screen = stack.use(await render(tree(), { router: "/" }));
  const cleanup = stack.move();
  const row = (shell: EnvironmentThreadShell) =>
    document.querySelector<HTMLElement>(`[data-sidebar-row="${keyOf(shell)}"]`);
  return {
    screen,
    command,
    show,
    row,
    select: (shell: EnvironmentThreadShell) =>
      userEvent.click(page.elementLocator(row(shell)!), {
        modifiers: ["ControlOrMeta"],
        position: { x: 40, y: 12 },
      }),
    update: async (next: readonly EnvironmentThreadShell[]) => {
      vi.mocked(useQuietThreadShells).mockReturnValue([...next]);
      await screen.rerender(tree());
    },
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  };
}

const hidden = thread("Hidden", grouped);
const other = thread("Other", grouped);
const shown = thread("Shown");

async function selectThenCollapse(sidebar: Awaited<ReturnType<typeof mountSidebar>>) {
  await sidebar.select(hidden);
  await sidebar.select(shown);
  expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(2);
  await userEvent.click(sidebar.screen.getByRole("button", { name: /^Batch/ }).first());
  await vi.waitFor(() => expect(sidebar.row(hidden)).toBeNull());
}

it("offers bulk actions only for the selected threads a collapsed group leaves in view", async () => {
  await using sidebar = await mountSidebar([hidden, other, shown]);
  await selectThenCollapse(sidebar);
  sidebar.show.mockImplementation(async () => "settle");
  await userEvent.click(page.elementLocator(sidebar.row(shown)!), { button: "right" });

  await vi.waitFor(() => expect(sidebar.command).toHaveBeenCalled());
  const labels = (sidebar.show.mock.calls[0]![0] as ReadonlyArray<{ label: string }>).map(
    (item) => item.label,
  );
  expect(labels).toContain("Settle (1)");
  expect(labels).toContain("Delete (1)");
  expect(sidebar.command.mock.calls.map(([call]) => call.input.threadId)).toEqual([shown.id]);
});

it("drags only the selected threads a collapsed group leaves in view", async () => {
  await using sidebar = await mountSidebar([hidden, other, shown]);
  await selectThenCollapse(sidebar);
  const composer = sidebar.screen.getByTestId("composer").element();
  const dropped: ScopedThreadRef[][] = [];
  composer.addEventListener(THREAD_CONTEXT_DROP_EVENT, (event) =>
    dropped.push((event as CustomEvent<ScopedThreadRef[]>).detail),
  );
  const from = sidebar.row(shown)!;
  const start = from.getBoundingClientRect();
  const end = composer.getBoundingClientRect();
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
  await act(async () => {
    from.dispatchEvent(pointer("pointerdown", start.x + 40, start.y + 12, 1));
  });
  await act(async () => {
    document.dispatchEvent(pointer("pointermove", start.x + 60, start.y + 12, 1));
  });
  await act(async () => {
    document.dispatchEvent(pointer("pointermove", end.x + 50, end.y + 50, 1));
  });
  await act(async () => {
    document.dispatchEvent(pointer("pointerup", end.x + 50, end.y + 50, 0));
  });
  expect(dropped.map((refs) => refs.map((ref) => ref.threadId))).toEqual([[shown.id]]);
});

it("ends a rename when its row leaves the list, and does not reopen it with the row", async () => {
  const renamed = thread("Old title");
  await using sidebar = await mountSidebar([renamed, shown]);
  await userEvent.dblClick(sidebar.screen.getByText("Old title").first());
  const input = sidebar.screen.getByRole("textbox", { name: "Thread title" });
  await userEvent.fill(input, "Draft");

  await sidebar.update([{ ...renamed, archivedAt: "2026-01-02T00:00:00.000Z" }, shown]);
  await expect.element(input).not.toBeInTheDocument();

  await sidebar.update([{ ...renamed, title: "Newer title" }, shown]);
  await expect.element(sidebar.screen.getByText("Newer title").first()).toBeInTheDocument();
  await expect.element(input).not.toBeInTheDocument();
  expect(sidebar.command).not.toHaveBeenCalled();
});

it.each([
  { move: "starts working", change: { runtime: runningRuntime } },
  {
    move: "is settled",
    change: { settledOverride: "settled", settledAt: "2026-01-03T00:00:00.000Z" } as const,
  },
])("keeps a rename open when its thread $move into a collapsed shelf", async ({ change }) => {
  const renamed = thread("Old title");
  await using sidebar = await mountSidebar([renamed, shown]);
  await act(() =>
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true }),
  );
  await userEvent.dblClick(sidebar.screen.getByText("Old title").first());
  const input = sidebar.screen.getByRole("textbox", { name: "Thread title" });
  await userEvent.fill(input, "Draft");

  await sidebar.update([{ ...renamed, ...change }, shown]);
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("!");
  await expect.element(input).toHaveValue("Draft!");

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(sidebar.row(renamed)).toBeNull());
});

it("keeps the typed title when a rename's row moves to another section", async () => {
  const renamed = thread("Old title");
  await using sidebar = await mountSidebar([
    renamed,
    thread("Done", { settledOverride: "settled", settledAt: "2026-01-02T00:00:00.000Z" }),
  ]);
  await userEvent.click(sidebar.screen.getByRole("button", { name: /^Settled/ }));
  await userEvent.dblClick(sidebar.screen.getByText("Old title").first());
  const input = sidebar.screen.getByRole("textbox", { name: "Thread title" });
  await userEvent.fill(input, "Draft");

  await sidebar.update([
    { ...renamed, settledOverride: "settled", settledAt: "2026-01-03T00:00:00.000Z" },
  ]);
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("!");
  await expect.element(input).toHaveValue("Draft!");
});

it.each(["{Enter}", "{Escape}"])(
  "returns focus to the row after %s ends a rename in the narrow sidebar",
  async (finish) => {
    const renamed = thread("Old title");
    await using sidebar = await mountSidebar([shown, renamed], true);
    await userEvent.click(sidebar.screen.getByRole("button", { name: "Toggle Sidebar" }));
    await vi.waitFor(() => expect(sidebar.row(renamed)).not.toBeNull());
    const row = page.elementLocator(sidebar.row(renamed)!);
    await expect.element(row).toBeVisible();
    await act(() => sidebar.row(renamed)!.focus());
    await userEvent.keyboard("{F2}");
    const input = page.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard(finish);
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(row).toHaveFocus();
  },
);
