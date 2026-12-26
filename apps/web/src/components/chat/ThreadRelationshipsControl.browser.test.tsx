import "~/index.css";
import * as DateTime from "effect/DateTime";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  threadTitles: {} as Record<string, string>,
  threadTitlesLookup: "settled" as "settled" | "pending" | "failed",
  archivedThreads: [] as unknown[],
  settledDelegations: [] as unknown[],
  sideChatStatuses: new Map<string, string | null>(),
  linkedOpen: "linked" as "linked" | "unavailable",
  providers: new Map<string, ReadonlyArray<ServerProvider>>(),
}));

vi.mock(import("../../state/linkedThreadView"), async (original) => ({
  ...(await original()),
  readLinkedThreadOpen: async () => state.linkedOpen,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false, error: null }
      : {
          data: state.threadTitlesLookup === "settled" ? state.threadTitles : null,
          isSuccess: state.threadTitlesLookup === "settled",
          isPending: state.threadTitlesLookup === "pending",
          error: state.threadTitlesLookup === "failed" ? "Lookup failed" : null,
        }) as never,
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useReopenedRemoteTasks: () => new Set(),
  useSettledDelegations: (() => state.settledDelegations) as never,
  useThreadHasSubagents: (() => false) as never,
  useSideChatRowStatuses: (() => state.sideChatStatuses) as never,
  useQuietThreadShellSelector: (() => null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentLabel: (() => null) as never,
  useEnvironmentConnected: (() => false) as never,
  useEnvironmentProvidersIgnoringCheckedAt: (() => state.providers) as never,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { ScrollArea } from "../ui/scroll-area";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.threadTitles = { source: "Source" };
  state.threadTitlesLookup = "settled";
  state.archivedThreads = [];
  state.settledDelegations = [];
  state.sideChatStatuses = new Map();
  state.linkedOpen = "linked";
  state.providers = new Map();
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("reports a rejected %s command and clears the busy state", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
  );

  if (action === "merge") {
    await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
  } else {
    await screen.getByRole("button", { name: "More thread actions" }).click();
    await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
  }

  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("button", {
        name: action === "merge" ? "Merge back to source conversation" : "More thread actions",
      }),
    )
    .toBeEnabled();
});

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("clears the previous %s error after a successful retry", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
    { router: "/environment/fork" },
  );

  const runAction = async () => {
    if (action === "merge") {
      await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
    } else {
      await screen.getByRole("button", { name: "More thread actions" }).click();
      await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
    }
  };

  await runAction();
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  state.commandSucceeds = true;
  await runAction();

  await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      action === "merge" ? "/environment/source" : "/environment/fork",
    );
  });
  if (action === "disconnect") {
    await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeEnabled();
  }
});

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

it("keeps focus on the list when Show more pages reveal the last rows", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const environmentId = EnvironmentId.make("local");
  const { updatedAt } = projection.thread;
  state.projection = {
    ...projection,
    subagents: Array.from({ length: 7 }, (_, index) => ({
      id: NodeId.make(`agent-${index}`),
      threadId: projection.thread.id,
      runId: null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: projection.thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`omitted-child-${index}`),
      nativeTaskRef: null,
      prompt: `Inspect the change part ${index}`,
      title: `Agent ${index}`,
      model: null,
      status: "completed",
      result: null,
      startedAt: null,
      completedAt: updatedAt,
      updatedAt,
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await screen.getByRole("button", { name: "Show 1 more" }).click();
  await expect.element(screen.getByRole("list", { name: "Related threads" })).toHaveFocus();
});

it("shows a lineage thread's full title with its text direction in the row and tooltip", async () => {
  setup();
  const longTitle = "عنوان المحادثة الرئيسية مع تفاصيل العمل في المشروع";
  const sourceThread = {
    ...(state.projection as { thread: Record<string, unknown> }).thread,
    id: "source",
    title: longTitle,
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  state.relatedShells = [sourceThread];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

  const rowTitle = page.getByText(longTitle, { exact: true });
  await expect.element(rowTitle).toHaveAttribute("dir", "rtl");
  await userEvent.hover(rowTitle);
  await vi.waitFor(() => {
    const title = document.querySelector('[data-slot="tooltip-popup"] [dir="rtl"]');
    expect(title?.textContent).toBe(longTitle);
  });
});

it("updates the lineage hover card when a delegated child changes Fast mode", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("opus-child");
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const model = "claude-opus-5-5";
  const title = "Opus child";
  const selection = (fastMode: boolean) => ({
    instanceId,
    model,
    options: [{ id: "fastMode", value: fastMode }],
  });
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: DateTime.formatIso(projection.thread.updatedAt),
    models: [
      {
        slug: model,
        name: "Opus 5.5",
        isCustom: false,
        capabilities: {
          optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  };
  state.providers.set(environmentId, [provider]);
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        childThreadId: childId,
        providerThreadId: null,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title,
        origin: "app_owned",
        createdBy: "agent",
        status: "running",
        driver: provider.driver,
        providerInstanceId: instanceId,
        model,
        modelSelection: selection(false),
        result: null,
        startedAt: projection.thread.updatedAt,
        completedAt: null,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  } satisfies OrchestrationV2ThreadProjection;
  const childShell = (fastMode: boolean) => ({
    ...projection.thread,
    id: childId,
    title,
    providerInstanceId: instanceId,
    modelSelection: selection(fastMode),
    lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
  });
  // The panel is memoized and its state is mocked, so a changed prop makes it read again.
  const panel = (showSideChats = false) => (
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats={showSideChats}
    />
  );

  state.relatedShells = [childShell(true)];
  await using screen = await render(panel());
  await userEvent.hover(screen.getByText(title, { exact: true }));
  const popup = page.getByText("Opus 5.5", { exact: true });
  const fast = page.getByText("Fast mode on", { exact: true });
  await expect.element(fast).toBeInTheDocument();

  state.relatedShells = [childShell(false)];
  await screen.rerender(panel(true));
  await expect.element(popup).toBeVisible();
  await expect.element(fast).not.toBeInTheDocument();
});

it("shows a side chat's full title in its tooltip", async () => {
  setup();
  const longTitle = "Side chat question with a title that the side chat row truncates";
  state.relatedShells = [
    {
      id: "side",
      title: longTitle,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
        sideChat: true,
      },
    },
  ];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage={false}
      showSideChats
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a remote subagent's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Investigate a remote subagent issue across linked environments";
  const remoteEnvId = EnvironmentId.make("remote-env");
  const remoteThreadId = ThreadId.make("remote-thread");
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: longTitle,
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: remoteThreadId,
          label: "Remote VM with a long machine name in the office",
        },
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>,
    { router: "/environment/fork" },
  );

  // A finished remote task sits with the other finished agents, not in its own list.
  await expect
    .element(screen.getByRole("button", { name: new RegExp(longTitle) }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // A long environment label must not squeeze the title out of the row.
  expect(
    page.getByText(longTitle, { exact: true }).element().getBoundingClientRect().width,
  ).toBeGreaterThan(0);
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  // This client is not connected there, so the row reads the thread through this environment.
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Read the thread on Remote VM with a long machine name in the office",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("lists a finished remote subagent whose record is outside the loaded history, once", async () => {
  setup();
  const at = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  const remote = (name: string, title: string) => ({
    id: NodeId.make(name),
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    driver: "remote",
    providerInstanceId: "provider",
    title,
    model: null,
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    remoteChild: {
      environmentId: EnvironmentId.make("remote-env"),
      threadId: ThreadId.make(`thread-${name}`),
      label: "Remote",
    },
  });
  state.settledDelegations = [remote("older", "Older task"), remote("loaded", "Summary title")];
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        ...remote("loaded", "Loaded title"),
        threadId,
        createdBy: "agent",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        result: null,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const previous = screen.getByRole("button", { name: /Previous agents/ });
  await expect.element(previous).toHaveTextContent("Previous agents2");
  await previous.click();
  await expect.element(screen.getByRole("button", { name: /Older task/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Loaded title/ })).toBeVisible();
  expect(screen.getByText("Summary title").query()).toBeNull();
});

const remoteCodex = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  status: "ready",
  enabled: true,
  installed: true,
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-10-31T20:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "Catalog GPT",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "xhigh", label: "Extra High" }],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;
const xhigh = { id: "reasoningEffort", value: "xhigh" };
const askedFor = { instanceId: remoteCodex.instanceId, model: "gpt-5.4" };

it.each([
  [
    "the effort asked for, unconnected",
    false,
    { modelSelection: { ...askedFor, options: [xhigh] } },
    "GPT-5.4 · xhigh",
  ],
  [
    "the effort asked for, connected",
    true,
    { modelSelection: { ...askedFor, options: [xhigh] } },
    "Catalog GPT · Extra High",
  ],
  [
    "the effort the run used when none was asked for",
    false,
    { modelSelection: askedFor, executedEffort: xhigh },
    "GPT-5.4 · xhigh",
  ],
  [
    "the model that ran instead",
    false,
    { modelSelection: { ...askedFor, options: [xhigh] }, executedModel: "gpt-5.4-mini" },
    "GPT-5.4-Mini",
  ],
  ["an old record's model alone", false, {}, "GPT-5.4"],
])(
  "names a remote subagent's model in its tooltip: %s",
  async (_name, connected, record, shown) => {
    setup();
    if (connected) state.providers = new Map([["remote-env", [remoteCodex]]]);
    const at = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
    state.projection = {
      ...(state.projection as Record<string, unknown>),
      subagents: [
        {
          id: NodeId.make("remote-agent"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: "remote",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Run remote task",
          title: "Remote task",
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: at,
          completedAt: null,
          updatedAt: at,
          remoteChild: {
            environmentId: EnvironmentId.make("remote-env"),
            threadId: ThreadId.make("remote-thread"),
            label: "Remote",
          },
          ...record,
        },
      ],
    };
    await using screen = await render(
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />,
      { router: "/environment/fork" },
    );
    await userEvent.hover(screen.getByRole("button", { name: /Remote task/ }));
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-slot="tooltip-popup"] .text-foreground\\/75')?.textContent,
      ).toBe(shown),
    );
  },
);

it("shows how long a running remote subagent has been running, as a local one does", async () => {
  setup();
  const remoteTitle = "Remote subagent running on a linked machine";
  using _timers = fakeTimers();
  vi.setSystemTime(new Date("2026-11-23T12:12:00.000Z"));
  const startedAt = DateTime.makeUnsafe("2026-11-23T12:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "remote",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: remoteTitle,
        model: null,
        status: "running",
        result: null,
        startedAt,
        completedAt: null,
        updatedAt: startedAt,
        remoteChild: {
          environmentId: EnvironmentId.make("remote-env"),
          threadId: ThreadId.make("remote-thread"),
          label: "127x05",
        },
      },
    ],
  };
  const [running] = (state.projection as { subagents: [OrchestrationV2Subagent] }).subagents;
  state.projection = {
    ...(state.projection as object),
    subagents: [
      running,
      {
        ...running,
        id: NodeId.make("running-follow-up"),
        title: "Earlier running task",
        startedAt: DateTime.makeUnsafe("2026-11-23T11:59:00.000Z"),
      },
      {
        ...running,
        id: NodeId.make("queued-follow-up"),
        title: "Queued follow-up",
        status: "pending",
        startedAt: null,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  // Assert synchronously: expect.element polls on timers this test fakes.
  const row = screen.getByRole("button", { name: new RegExp(remoteTitle) });
  expect(row.element().textContent).toContain("12m");
  expect(screen.getByText("Queued follow-up", { exact: true }).query()).toBeNull();
  expect(screen.getByText("Earlier running task", { exact: true }).query()).toBeNull();
  expect(screen.getByRole("heading", { name: "Lineage · 1 running" }).query()).not.toBeNull();
});

it("explains why Merge back is unavailable before the fork completes a run", async () => {
  setup();
  state.projection = { ...(state.projection as Record<string, unknown>), runs: [] };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const mergeBack = screen.getByRole("button", { name: "Merge back to source conversation" });
  await userEvent.hover(mergeBack);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Complete a run in this fork before merging it back",
    ),
  );

  state.commandSucceeds = true;
  await mergeBack.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it.each([
  // Read-only through the environment this thread is on, which links there.
  { linkedOpen: "linked", pathname: "/linked/environment/parent-env/parent-thread" },
  // Without a link back, the thread's own page asks to connect.
  { linkedOpen: "unavailable", pathname: "/parent-env/parent-thread" },
] as const)(
  "shows a delegated-from thread's full title and opens it when $linkedOpen",
  async (open) => {
    setup();
    state.linkedOpen = open.linkedOpen;
    const longTitle = "Parent task delegated from another machine that has a long description";
    state.projection = {
      ...(state.projection as Record<string, unknown>),
      thread: {
        ...(state.projection as { thread: Record<string, unknown> }).thread,
        delegatedFrom: {
          environmentId: EnvironmentId.make("parent-env"),
          threadId: ThreadId.make("parent-thread"),
          title: longTitle,
        },
      },
    };
    await using screen = await render(
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />,
      { router: "/environment/fork" },
    );

    const row = screen.getByRole("button", { name: new RegExp(longTitle) });
    await userEvent.hover(row);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
        longTitle,
      ),
    );
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
      "Open parent agent on a linked environment",
    );

    await row.click({ force: true });
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(open.pathname));
  },
);

it("hides a deleted fork and keeps unloaded and archived forks with their current titles", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.threadTitles = { "unloaded-fork": "Unloaded fork", "archived-fork": "Archived fork" };
  state.archivedThreads = [
    {
      ...projection.thread,
      id: ThreadId.make("archived-fork"),
      title: "Old archived title",
      archivedAt: projection.thread.updatedAt,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "fork" },
    },
  ];
  state.projection = {
    ...projection,
    contextTransfers: ["deleted-fork", "unloaded-fork", "archived-fork"].map((id) => ({
      sourceThreadId: projection.thread.id,
      targetThreadId: ThreadId.make(id),
      status: "pending",
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await expect.element(screen.getByText("Unloaded fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Archived fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("deleted-fork", { exact: true })).not.toBeInTheDocument();
});

it.each([
  { lookup: "pending", visible: false },
  { lookup: "settled", visible: false },
  { lookup: "failed", visible: true },
] as const)(
  "handles a transfer-only side chat when the title lookup is $lookup",
  async ({ lookup, visible }) => {
    setup();
    const target = "side-chat-without-shell";
    state.threadTitlesLookup = lookup;
    state.projection = {
      ...(state.projection as object),
      contextTransfers: [
        { sourceThreadId: threadId, targetThreadId: ThreadId.make(target), status: "completed" },
      ],
    };
    await using screen = await render(
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />,
    );

    await expect
      .element(screen.getByRole("heading", { name: "Lineage", exact: true }))
      .toBeVisible();
    const row = screen.getByText(target, { exact: true });
    if (visible) await expect.element(row).toBeVisible();
    else expect(row.query()).toBeNull();
  },
);

it("shares the hover delay between adjacent lineage rows", async () => {
  setup();
  await page.viewport(900, 600);
  state.relatedShells = [
    { id: "source", title: "First agent", lineage: { parentThreadId: null } },
    {
      id: "child",
      title: "Second agent",
      lineage: { parentThreadId: threadId, relationshipToParent: "fork", sideChat: false },
    },
  ];
  await using screen = await render(
    <SharedTooltipProvider>
      {/* At the right edge as in the app, so the tooltip opens beside the rows, not over them. */}
      <div style={{ width: 240, marginInlineStart: "auto" }}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats={false}
        />
      </div>
    </SharedTooltipProvider>,
  );
  using _timers = fakeTimers();
  const first = screen.getByRole("button", { name: /^First agent/ });
  const second = screen.getByRole("button", { name: /^Second agent/ });
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(200));
  expect(first.element()).toHaveAttribute("aria-describedby");
  await userEvent.hover(second);
  // A pointer that may be heading for the open popup gets 40 ms before the next tooltip takes over.
  await act(() => vi.advanceTimersByTime(40));
  expect(second.element()).toHaveAttribute("aria-describedby");
  expect(first.element()).not.toHaveAttribute("aria-describedby");
});

it.each([1, 18])("continues scrolling the panel past a list of %i subagents", async (count) => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.projection = projection;
  state.relatedShells = Array.from({ length: count }, (_, index) => ({
    id: ThreadId.make(`subagent-${index}`),
    title: `Subagent ${index}`,
    forkedFrom: null,
    lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
    activityRunStatus: "running",
    status: "running",
  }));
  await using screen = await render(
    <div data-testid="panel" style={{ height: 320, width: 280 }}>
      <ScrollArea>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats
        />
        <div style={{ height: 600 }} />
      </ScrollArea>
    </div>,
  );
  if (count > 6) {
    await screen.getByRole("button", { name: "Show 12 more" }).click();
    await expect.element(screen.getByText("Subagent 17", { exact: true })).toBeInTheDocument();
  }
  const list = screen.getByRole("list", { name: "Related threads" }).element();
  const viewport = screen
    .getByTestId("panel")
    .element()
    .querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
  list.scrollTop = list.scrollHeight;
  if (count > 6) expect(list.scrollTop).toBeGreaterThan(0);
  viewport.scrollTop = 0;
  await userEvent.wheel(list, { delta: { y: 300 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
});

const sideChatShell = (id: string, extra: Record<string, unknown> = {}) => ({
  id: ThreadId.make(id),
  title: `Side chat ${id}`,
  forkedFrom: null,
  archivedAt: null,
  lineage: {
    parentThreadId: threadId,
    relationshipToParent: "fork",
    rootThreadId: threadId,
    sideChat: true,
  },
  activityRunStatus: null,
  status: "completed",
  ...extra,
});

const archivedAt = DateTime.makeUnsafe("2026-12-19T00:00:00.000Z");

function renderPanel() {
  return render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />,
  );
}

it("leaves archived side chats out of the list of a parent that is not archived", async () => {
  setup();
  state.relatedShells = [sideChatShell("active")];
  state.threadTitles = {
    archived: "Side chat archived",
    "archived-fork": "Side chat archived-fork",
  };
  state.archivedThreads = [
    sideChatShell("archived", { archivedAt }),
    {
      ...sideChatShell("archived-fork", { archivedAt }),
      lineage: { parentThreadId: threadId, relationshipToParent: "fork" },
    },
  ];
  await using screen = await renderPanel();
  await expect.element(screen.getByText("Side chat active", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Side chat archived", { exact: true }))
    .not.toBeInTheDocument();
  // Other relations keep listing their archived members.
  await expect.element(screen.getByText("Side chat archived-fork", { exact: true })).toBeVisible();
});

it("lists a side chat again once it is unarchived", async () => {
  setup();
  state.archivedThreads = [sideChatShell("returning", { archivedAt })];
  await using first = await renderPanel();
  await expect
    .element(first.getByText("Side chat returning", { exact: true }))
    .not.toBeInTheDocument();
  await first[Symbol.asyncDispose]();

  state.archivedThreads = [];
  state.relatedShells = [sideChatShell("returning")];
  await using second = await renderPanel();
  await expect.element(second.getByText("Side chat returning", { exact: true })).toBeVisible();
});

it("keeps listing archived side chats under an archived parent", async () => {
  setup();
  state.projection = {
    ...(state.projection as { thread: Record<string, unknown> }),
    thread: { ...(state.projection as { thread: Record<string, unknown> }).thread, archivedAt },
  };
  state.threadTitles = { archived: "Side chat archived" };
  state.archivedThreads = [sideChatShell("archived", { archivedAt })];
  await using screen = await renderPanel();
  await expect.element(screen.getByText("Side chat archived", { exact: true })).toBeVisible();
});

const agentShell = (id: string, extra: Record<string, unknown> = {}) => ({
  ...sideChatShell(id),
  title: `Agent ${id}`,
  lineage: {
    parentThreadId: threadId,
    relationshipToParent: "subagent",
    rootThreadId: threadId,
  },
  ...extra,
});

it("leaves archived finished agents out of the list and keeps the ones at work", async () => {
  setup();
  state.relatedShells = [agentShell("active")];
  state.archivedThreads = [
    agentShell("archived", { archivedAt }),
    agentShell("archived-failed", { archivedAt, status: "failed" }),
    agentShell("archived-running", {
      archivedAt,
      activityRunStatus: "running",
      status: "running",
    }),
  ];
  await using screen = await renderPanel();
  await expect.element(screen.getByText("Agent archived-running", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await expect.element(screen.getByText("Agent active", { exact: true })).toBeVisible();
  for (const name of ["Agent archived", "Agent archived-failed"]) {
    await expect.element(screen.getByText(name, { exact: true })).not.toBeInTheDocument();
  }
});

it("lists an unarchived agent even while the archive still holds a stale copy", async () => {
  setup();
  state.archivedThreads = [agentShell("returning", { archivedAt })];
  state.relatedShells = [agentShell("returning")];
  await using screen = await renderPanel();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await expect.element(screen.getByText("Agent returning", { exact: true })).toBeVisible();
});

it("keeps listing archived agents under an archived parent", async () => {
  setup();
  state.projection = {
    ...(state.projection as { thread: Record<string, unknown> }),
    thread: { ...(state.projection as { thread: Record<string, unknown> }).thread, archivedAt },
  };
  state.archivedThreads = [agentShell("archived", { archivedAt })];
  await using screen = await renderPanel();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await expect.element(screen.getByText("Agent archived", { exact: true })).toBeVisible();
});

it("shows no status for an idle side chat and a status only when it says something", async () => {
  setup();
  state.relatedShells = [
    sideChatShell("idle"),
    sideChatShell("busy"),
    sideChatShell("broken"),
    sideChatShell("asking"),
  ];
  state.sideChatStatuses = new Map([
    ["idle", null],
    ["busy", "running"],
    ["broken", "failed"],
    ["asking", "waiting"],
  ]);
  await using screen = await renderPanel();
  await expect.element(screen.getByText("Side chats · 1 running")).toBeVisible();
  const rows = document.querySelectorAll("[data-thread-side-chats-panel] li");
  const text = (title: string) =>
    [...rows].find((row) => row.textContent?.includes(title))?.textContent ?? "";
  expect(text("Side chat idle")).toBe("Side chat idle");
  expect(text("Side chat busy")).toContain("Running");
  expect(text("Side chat broken")).toContain("Failed");
  expect(text("Side chat asking")).toContain("Waiting");
  expect(document.querySelector("[data-thread-side-chats-panel]")?.textContent).not.toContain(
    "Done",
  );
});

function makeSwitchedProviders() {
  const claudeId = ProviderInstanceId.make("claude_pool");
  const gemini1Id = ProviderInstanceId.make("antigravity");
  const gemini2Id = ProviderInstanceId.make("antigravity_2");
  const providers: ReadonlyArray<ServerProvider> = [
    {
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: gemini1Id,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Gemini 1",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: gemini2Id,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Gemini 2",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  return { claudeId, gemini2Id, providers };
}

it("updates the lineage row icon, badge, and hover card when a delegated child switches providers", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("switched-child");
  const title = "Switched child";
  const { claudeId, gemini2Id, providers } = makeSwitchedProviders();
  state.providers.set(environmentId, providers);
  const completedOnClaude = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("task:switched"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("node:parent"),
        createdBy: "agent",
        prompt: "Work",
        origin: "app_owned",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        title,
        model: "claude-opus-5-5",
        modelSelection: { instanceId: claudeId, model: "claude-opus-5-5" },
        status: "completed",
        result: "done",
        startedAt: projection.thread.createdAt,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  } satisfies OrchestrationV2ThreadProjection;
  const switchedChildShell = (status: "running" | "completed") => ({
    ...makeThreadFixture({
      id: childId,
      title,
      providerInstanceId: gemini2Id,
      modelSelection: { instanceId: gemini2Id, model: "gemini-4-neon" },
      lineage: {
        parentThreadId: projection.thread.id,
        rootThreadId: projection.thread.id,
        relationshipToParent: "subagent",
      },
    }).source,
    status,
    activityRunStatus: status === "running" ? ("running" as const) : null,
  });

  state.projection = completedOnClaude;
  state.relatedShells = [switchedChildShell("running")];
  // The panel is memoized and its state is mocked, so a changed prop makes it read again.
  const panel = (showSideChats = false) => (
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats={showSideChats}
    />
  );
  await using screen = await render(panel());

  const activeRow = screen.getByRole("button", { name: new RegExp(title) });
  await expect.element(activeRow).toBeVisible();
  expect(activeRow.element().textContent).toContain("G2");
  expect(activeRow.element().querySelector('svg[viewBox="0 0 128 128"] image')).not.toBeNull();

  state.relatedShells = [switchedChildShell("completed")];
  await screen.rerender(panel(true));
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const previousRow = screen.getByRole("button", { name: new RegExp(title) });
  await expect.element(previousRow).toBeVisible();
  expect(previousRow.element().textContent).toContain("G2");
  expect(previousRow.element().querySelector('svg[viewBox="0 0 128 128"] image')).not.toBeNull();

  await userEvent.hover(previousRow);
  await vi.waitFor(() => {
    const popup = document.querySelector('[data-slot="tooltip-popup"]');
    expect(popup?.textContent).toContain("4 Neon · Gemini 2");
    expect(popup?.querySelector('svg[viewBox="0 0 128 128"] image')).not.toBeNull();
  });
});
