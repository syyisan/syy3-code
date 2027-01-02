import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  AuthTerminalOperateScope,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { initializeI18n } from "~/i18n/initializeI18n";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const otherProjectId = ProjectId.make("other-project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const taskReaders = vi.hoisted(() => new Set<() => void>());
const state = vi.hoisted(() => ({
  connected: true,
  capabilities: {} as Record<string, boolean>,
  platform: { os: "linux" },
  terminal: true,
  pendingPhase: null as "connecting" | "connected" | null,
  tasksLoaded: true,
  remove: vi.fn(),
  taskRows: [] as ScheduledTask[],
  get tasks() {
    return this.taskRows;
  },
  set tasks(rows: ScheduledTask[]) {
    this.taskRows = rows;
    for (const notify of taskReaders) notify();
  },
  secondary: false,
  projectScoped: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
  linkedOpen: "linked" as "linked" | "unavailable",
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  // GTProvider leaves its locale in a cookie; this sets it back to English.
  initializeI18n(() => {});
  state.connected = true;
  state.capabilities = { oneTimeSchedules: true };
  state.platform = { os: "linux" };
  state.terminal = true;
  state.pendingPhase = null;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.secondary = false;
  state.projectScoped = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: (_id, scope) => scope === AuthTerminalOperateScope && state.terminal,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.pendingPhase ?? (state.connected ? "connected" : "disconnected") },
    serverConfig: state.connected
      ? { environment: { platform: state.platform, capabilities: state.capabilities } }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: state.projectScoped
        ? {
            kind: "project",
            label: "Project",
            members: [{ id: projectId, environmentId }],
            environmentIds: [environmentId],
          }
        : { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
const scopeFilter = vi.hoisted(() => vi.fn(() => true));
vi.mock(import("./scheduledTasksSettings.logic"), async (original) => ({
  ...(await original()),
  matchesScheduledTaskScope: scopeFilter,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
function subscribeToTasks(notify: () => void) {
  taskReaders.add(notify);
  return () => void taskReaders.delete(notify);
}
// Mirrors the real query: a null request (disconnected environment) has no data, and a changed
// list re-renders its readers.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const tasks = useSyncExternalStore(subscribeToTasks, () => state.tasks);
    return {
      data:
        request === null || request === threadFamilyRead
          ? request
          : { tasks: state.tasksLoaded ? tasks : [] },
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/linkedThreadView"), async (original) => ({
  ...(await original()),
  readLinkedThreadOpen: async () => state.linkedOpen,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: projectId, environmentId, title: "Project" },
    { id: otherProjectId, environmentId, title: "Other project" },
  ]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it.each([false, true])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });

  it.each([
    { runs: "in new threads", threadId: null, hidden: "gpt-5.4", name: "GPT-5.4" },
    { runs: "in one thread", threadId: task.threadId, hidden: "gpt-5.5", name: "Bound model" },
  ])("names the hidden model of a task that runs $runs", async ({ threadId, hidden, name }) => {
    const selection = setupEffortTask();
    state.tasks = [{ ...task, threadId, modelSelection: selection }];
    state.settings = {
      ...state.settings,
      providerModelPreferences: {
        [selection.instanceId]: { hiddenModels: [hidden], modelOrder: [] },
      },
    };
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("button", { name: "Save task" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name, exact: true }), { timeout: 3_000 })
      .toBeVisible();
  });

  it("keeps changes another client saved while the form was open", async () => {
    setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    const live = { ...state.tasks[0]!, prompt: "Prompt from another client", enabled: false };
    state.tasks = [live];
    await screen.rerender(
      <ScheduledTasksSettings environmentId={environmentId} taskId={task.id} />,
    );
    // Any task's run sends the whole list again.
    state.tasks = [{ ...live }];
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    // Fields left out of the request keep their stored value.
    expect({ ...live, ...state.upsert.mock.lastCall?.[1].input }).toMatchObject({
      title: "New title",
      prompt: live.prompt,
      enabled: false,
    });
  });

  it("saves a task another client moved out of the project Settings shows", async () => {
    setupEffortTask();
    state.projectScoped = true;
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByLabelText("Project", { exact: true })).toBeVisible();
    state.tasks = [{ ...state.tasks[0]!, projectId: otherProjectId }];
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({ title: "New title", projectId: otherProjectId }),
      }),
    );
  });

  it("follows a schedule type another client saved after a look at Once", async () => {
    setupEffortTask();
    const daily = {
      ...state.tasks[0]!,
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
    } as const;
    state.tasks = [daily];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Once", exact: true }).click();
    await page.getByRole("button", { name: "At a time", exact: true }).click();
    const schedule = { type: "interval", everyMs: 7_200_000 } as const;
    await act(() => {
      state.tasks = [{ ...daily, schedule }];
    });
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    expect(state.upsert.mock.lastCall?.[1].input).toMatchObject({ title: "New title", schedule });
  });

  it("keeps the opening name typed again after another client renamed the task", async () => {
    setupEffortTask();
    const opened = { ...state.tasks[0]!, title: "Daily summary" };
    state.tasks = [opened];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "Team summary");
    const live = { ...opened, title: "Morning report" };
    await act(() => {
      state.tasks = [live];
    });
    await userEvent.fill(name, "Daily summary");
    // Any task's run sends the whole list again.
    await act(() => {
      state.tasks = [{ ...live }];
    });
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    expect(state.upsert.mock.lastCall?.[1].input).toMatchObject({ title: "Daily summary" });
  });

  it("shows loading instead of disconnected while a machine's config is pending", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    for (const phase of ["connecting", "connected"] as const) {
      state.pendingPhase = phase;
      await screen.rerender(<ScheduledTasksSettings key={phase} />);
      await expect
        .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
        .toBeVisible();
      await expect.element(screen.getByText("Environment disconnected")).not.toBeInTheDocument();
    }
    state.secondary = true;
    await screen.rerender(<ScheduledTasksSettings key="multi" />);
    await expect.element(screen.getByText(/Not connected/)).not.toBeInTheDocument();
    state.pendingPhase = null;
    await screen.rerender(<ScheduledTasksSettings key="disconnected" />);
    await expect.element(screen.getByText(/Not connected: Laptop/)).toBeVisible();
  });

  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });

  it("shows an accepted run as queued, then running, until its turn ends", async () => {
    setup();
    const accepted = { ...task, lastRunStatus: "succeeded", lastRunInProgress: true } as const;
    state.tasks = [{ ...accepted, lastRunQueued: true }];
    await using queued = await render(<ScheduledTasksSettings />);
    await expect.element(queued.getByText("Queued", { exact: true })).toBeVisible();
    await queued.unmount();

    state.tasks = [{ ...task, lastRunStatus: "succeeded", lastRunInProgress: true }];
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("Running", { exact: true })).toBeVisible();

    state.tasks = [{ ...task, lastRunStatus: "succeeded" }];
    await screen.rerender(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("Succeeded", { exact: true })).toBeVisible();
  });

  it("links the thread whose agent scheduled a task, unless the task runs in it", async () => {
    setup();
    const createdFrom = { threadId: ThreadId.make("scheduler"), title: "Release lead" };
    state.tasks = [{ ...task, createdFrom }];
    await using screen = await render(<ScheduledTasksSettings />, {
      router: "/settings/scheduled-tasks",
    });
    await expect.element(screen.getByText(/Scheduled by/)).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Release lead" }))
      .toHaveAttribute("href", `/${environmentId}/scheduler`);

    state.tasks = [{ ...task, createdFrom: { ...createdFrom, threadId: task.threadId! } }];
    await screen.rerender(<ScheduledTasksSettings />);
    await expect.element(screen.getByText(/Scheduled by/)).not.toBeInTheDocument();
  });

  it.each([
    { linkedOpen: "linked", pathname: "/linked/laptop/elsewhere/scheduler" },
    // Scheduling from there took no link back, so nothing says one was removed.
    { linkedOpen: "unavailable", pathname: "/elsewhere/scheduler" },
  ] as const)(
    "opens the scheduling thread on another machine when $linkedOpen",
    async ({ linkedOpen, pathname }) => {
      setup();
      state.linkedOpen = linkedOpen;
      const createdFrom = {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("scheduler"),
        title: "Release lead",
      };
      state.tasks = [{ ...task, createdFrom }];
      await using screen = await render(<ScheduledTasksSettings />, {
        router: "/settings/scheduled-tasks",
      });
      await screen.getByRole("link", { name: "Release lead" }).click();
      await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
    },
  );

  it("waits for every machine before saying there are no tasks", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(taskList(secondaryId), AsyncResult.success({ tasks: [], timeZone: "UTC" }));
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();

    await act(() =>
      registry.set(
        taskList(environmentId),
        AsyncResult.success({ tasks: [task], timeZone: "UTC" }),
      ),
    );
    await expect.element(screen.getByText("Review issues")).toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .not.toBeInTheDocument();
  });

  it("explains tasks on an empty machine, but not when the selection hides its tasks", async () => {
    setup();
    state.tasks = [];
    {
      await using screen = await render(<ScheduledTasksSettings />);
      await expect.element(screen.getByText("No scheduled tasks yet")).toBeVisible();
      await expect.element(screen.getByText("How a run works")).toBeVisible();
    }

    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    for (const id of [environmentId, secondaryId]) {
      registry.set(taskList(id), AsyncResult.success({ tasks: [], timeZone: "UTC" }));
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("How a run works")).toBeVisible();

    const hidden = { ...task, projectId: ProjectId.make("elsewhere") };
    scopeFilter.mockReturnValue(false);
    try {
      await act(() =>
        registry.set(
          taskList(secondaryId),
          AsyncResult.success({ tasks: [hidden], timeZone: "UTC" }),
        ),
      );
      await expect.element(screen.getByText("How a run works")).not.toBeInTheDocument();
      await expect.element(screen.getByText("No scheduled tasks", { exact: true })).toBeVisible();
    } finally {
      scopeFilter.mockReset().mockReturnValue(true);
    }
  });

  it("keeps the permitted representative as the creation target", async () => {
    setup();
    state.secondary = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
  });

  it("disables creation without a connected target", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("keeps a linked task's unsaved edits across a disconnect and reconnect", async () => {
    setup();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const name = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
    await expect.element(name).toHaveValue("Review issues");
    await userEvent.fill(name, "Review stale issues");

    state.connected = false;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);

    await expect.element(name).toHaveValue("Review stale issues");

    state.connected = true;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(name).toHaveValue("Review stale issues");
  });

  it.each([
    ["windows", "git status --porcelain | findstr ."],
    ["linux", 'test -n "$(git status --porcelain)"'],
  ])("shows a gate script example that runs on %s", async (os, example) => {
    setupEffortTask();
    state.capabilities = { scheduledTaskGateScripts: true };
    state.platform = { os };
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect
      .element(page.getByRole("textbox", { name: /^Gate script/ }))
      .toHaveAttribute("placeholder", example);
  });

  it("saves an edited gate script, and only offers one on servers that run it", async () => {
    setupEffortTask();
    state.capabilities = { oneTimeSchedules: true, scheduledTaskGateScripts: true };
    state.tasks = [{ ...state.tasks[0]!, gateScript: "test -f ready" }];
    {
      await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
      const gate = page.getByRole("textbox", { name: /^Gate script/ });
      await expect.element(gate).toHaveValue("test -f ready");
      await userEvent.fill(gate, " ");
      await userEvent.click(page.getByRole("button", { name: "Save task" }));
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ gateScript: null }),
        }),
      );
    }
    state.capabilities = { oneTimeSchedules: true };
    await using _older = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("textbox", { name: "Name" })).toBeVisible();
    expect(page.getByRole("textbox", { name: /^Gate script/ }).query()).toBeNull();
  });

  it("shows the gate script read-only without terminal access, and still saves the task", async () => {
    setupEffortTask();
    state.capabilities = { oneTimeSchedules: true, scheduledTaskGateScripts: true };
    state.terminal = false;
    state.tasks = [{ ...state.tasks[0]!, gateScript: "test -f ready" }];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const gate = page.getByRole("textbox", { name: /^Gate script/ });
    await expect.element(gate).toHaveValue("test -f ready");
    await expect.element(gate).toHaveAttribute("readonly");
    await expect.element(gate).toHaveAccessibleDescription(/only in Full access/);
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Renamed");
    await userEvent.click(page.getByRole("button", { name: "Save task" }));
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalled());
    const { input } = state.upsert.mock.lastCall![1];
    expect(input).toMatchObject({ title: "Renamed" });
    expect(input).not.toHaveProperty("gateScript");
  });

  it("saves a changed delivery, and only offers one where runs continue a conversation", async () => {
    setupEffortTask();
    state.capabilities = {
      oneTimeSchedules: true,
      scheduledTaskThreadModes: true,
      scheduledTaskSendMode: true,
    };
    state.tasks = [{ ...state.tasks[0]!, threadId: task.threadId, threadMode: "continue" }];
    const save = page.getByRole("button", { name: "Save task" });
    const delivery = page.getByRole("combobox", { name: "Delivery" });
    {
      await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
      await expect.element(delivery).toHaveTextContent("Queue");
      await userEvent.click(save);
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(1));
      // An untouched mode is left out, so a stale form keeps one changed elsewhere.
      expect(state.upsert.mock.lastCall?.[1].input).not.toHaveProperty("sendMode");
    }
    {
      await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
      await userEvent.click(delivery);
      await userEvent.click(page.getByRole("option", { name: "Steer or start" }));
      await userEvent.click(save);
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ sendMode: "auto" }),
        }),
      );
    }
    state.tasks = [{ ...state.tasks[0]!, threadMode: "fresh_session" }];
    await using _fresh = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("textbox", { name: "Name" })).toBeVisible();
    expect(delivery.query()).toBeNull();
  });

  it("offers no model choice for a task bound to a thread, whose runs use the thread's model", async () => {
    setupEffortTask();
    state.tasks = [{ ...state.tasks[0]!, threadId: task.threadId }];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const enabledPicker = document.querySelector(
      '[role="dialog"] [data-chat-provider-model-picker]:not(:disabled)',
    );
    expect(enabledPicker).toBeNull();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Bound model", exact: true }))
      .toBeDisabled();
  });

  it("keeps an editor the user opened when the linked task loads later", async () => {
    setup();
    state.tasksLoaded = false;
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    state.tasksLoaded = true;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);

    await expect.element(dialog.getByRole("heading", { name: "New task" })).toBeInTheDocument();
    await expect.element(name).toHaveValue("My draft");
  });

  it.each([
    { locale: "en", one: "minute", other: "minutes" },
    { locale: "de", one: "Minute", other: "Minuten" },
  ])(
    "labels intervals of 1, 15 and 1.5 as $one or $other in $locale",
    async ({ locale, one, other }) => {
      setup();
      const translations = await getTranslationsSnapshot(locale);
      await using _screen = await render(
        <GTProvider locale={locale} translations={translations}>
          <ScheduledTasksSettings taskId={task.id} />
        </GTProvider>,
      );
      const interval = page.elementLocator(document.getElementById("scheduled-task-interval")!);
      const unit = () =>
        document.getElementById("scheduled-task-interval")?.parentElement?.nextElementSibling;

      await expect.element(interval).toHaveValue(1);
      expect(unit()?.textContent).toBe(one);
      await userEvent.fill(interval, "15");
      await expect.poll(() => unit()?.textContent).toBe(other);
      await userEvent.fill(interval, "1.5");
      await expect.poll(() => unit()?.textContent).toBe(other);
    },
  );

  it("keeps a new task's draft when the user clicks outside the editor", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    await expect.element(dialog).toHaveAttribute("data-open");
    await expect.element(name).toHaveValue("My draft");
  });

  it("returns to the linked task's row when its editor closes", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("textbox", { name: "Name" })).toHaveValue(task.title);

    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));

    await expect.element(dialog).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: `Actions for ${task.title}` }))
      .toHaveFocus();
  });
});
