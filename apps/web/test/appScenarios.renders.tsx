// Render scenarios that mount the whole app (AppRoot with the app's router) on a thread,
// against the in-process environment in fakeEnvironment.ts. Counts cover ChatView, the
// chat and settings routes, the sidebar and the right panel, through the same stores and
// atoms the app reads. See renderScenarios.renders.tsx for the counting rules.
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CALM_HOST_PRESSURE,
  NodeId,
  ProviderInstanceId,
  RuntimeRequestId,
  ServerProvider,
  TurnItemId,
  type HostPressure,
  type ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter, type AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { vcsEnvironment } from "~/state/vcs";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  assistantItem,
  emitServerConfig,
  emitTerminalMetadata,
  emitThreadEvent,
  emitVcsStatus,
  installFakeEnvironment,
  isThreadSubscribed,
  runningRun,
  threadWithHistory,
  userItem,
  type FakeDriver,
  type FakeThread,
} from "./fakeEnvironment";
import { commitsSoFar, startCounting, stopCounting, type RenderReport } from "./renderCounter";
import { act, fakeTimers, render } from "./render";

// The socket is the only fake layer: client-runtime's driver hands every connection the
// in-process session. A string path, since a typed import pulls client-runtime's sources
// into this project, and imports inside, since the factory runs before this file's own.
vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// The fake server leaves most requests unanswered, which would raise the slow-request toast
// 15s of wall clock after each one, at a different point in every run.
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const GIT_STATUS_UPDATES = 20;
const HISTORY_TURNS = 20;
const STREAM_DELTAS = 30;
const TYPED_TEXT = "fix the flaky tests!";
const TERMINAL_UPDATES = 20;
const PRESSURE_SAMPLES = 20;
const SETTINGS_UPDATES = 10;
const PROVIDER_CHECKS = 10;
const TOOL_CALLS = 10;
// The stream scenarios leave a turn on their thread, so each streams into one no other opens.
const THREADS = ["thread-warm", "thread-a", "thread-b", "thread-live", "thread-tools"].map((name) =>
  threadWithHistory(name, HISTORY_TURNS),
);
const [WARM, A, B, LIVE, TOOLS] = THREADS.map((thread) => thread.id) as [
  ThreadId,
  ThreadId,
  ThreadId,
  ThreadId,
  ThreadId,
];

const SIDE_CHAT = { ...threadWithHistory("thread-side", HISTORY_TURNS), sideChatOf: WARM };

// The agent waits on two questions: an option to pick, then a typed answer. They take the same
// height, so moving between them leaves the composer inset that ChatView lays out unchanged.
const QUESTION_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const QUESTION_THREAD = threadWithHistory("thread-question", HISTORY_TURNS);
const QUESTION_REQUEST = RuntimeRequestId.make("thread-question-request");
const QUESTION = {
  ...QUESTION_THREAD,
  items: [
    ...QUESTION_THREAD.items,
    {
      id: TurnItemId.make(QUESTION_REQUEST),
      threadId: QUESTION_THREAD.id,
      runId: null,
      nodeId: NodeId.make(QUESTION_REQUEST),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: HISTORY_TURNS * 2,
      status: "completed",
      title: null,
      startedAt: QUESTION_AT,
      completedAt: QUESTION_AT,
      updatedAt: QUESTION_AT,
      type: "user_input_request",
      requestId: QUESTION_REQUEST,
      questions: [
        {
          id: "approach",
          header: "Approach",
          question: "Which approach should I take?",
          options: [
            { label: "Incremental", description: "One module at a time" },
            { label: "Rewrite", description: "Everything at once" },
          ],
        },
        {
          id: "tests",
          header: "Tests",
          question: "Which tests should I run?",
          options: [
            { label: "Changed", description: "Only what this touches" },
            { label: "All", description: "The whole suite" },
          ],
        },
      ],
    },
  ],
  runtimeRequests: [
    {
      id: QUESTION_REQUEST,
      nodeId: NodeId.make(QUESTION_REQUEST),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: QUESTION_AT,
      resolvedAt: null,
    },
  ],
} satisfies FakeThread;

installFakeEnvironment([...THREADS, SIDE_CHAT, QUESTION]);
// Desktop-sized, so the sidebar, composer and right panel lay out as they do in the app.
await page.viewport(1400, 900);
// A returning user: the first-run gate would otherwise wait on onboarding evidence.
const CLIENT_SETTINGS = {
  ...DEFAULT_CLIENT_SETTINGS,
  onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
};
__setClientSettingsForTests(CLIENT_SETTINGS);

async function quiet(interval = 100) {
  let seen = -1;
  await vi.waitFor(
    () => {
      const now = commitsSoFar();
      const settled = now === seen;
      seen = now;
      expect(settled).toBe(true);
    },
    { interval, timeout: 15_000 },
  );
}

// While a reply grows, frame timing decides whether the minimap sees the list before or after it
// follows to the end, so its renders vary from run to run. Events that share a frame share the
// list's layout renders too, so each one settles before the next.
const FRAME_TIMED = "TimelineMinimap";
const eventSettled = () => quiet(50);

// Relative times and durations re-render on minute and second ticks of the wall clock, so a
// window that spans a tick counts extra renders. Only Date is frozen; timers run for real.
const frozenClock = () =>
  fakeTimers({ toFake: ["Date"], now: new Date("2026-03-18T09:00:30.000Z") });

const threadPath = (threadId: ThreadId) => `/${ENVIRONMENT_ID}/${threadId}`;
const lastAnswer = (threadId: ThreadId) =>
  page.getByText(`Answer ${HISTORY_TURNS - 1} for ${threadId}.`);

// The app owns its router, as main.tsx does, so render() adds none.
async function mountApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const container = document.createElement("div");
  container.style.cssText = "height: 900px; width: 1400px;";
  const screen = await render(<AppRoot router={router} />, { container, router: false });
  return { screen, router };
}

async function openThread(threadId: ThreadId) {
  const app = await mountApp(threadPath(threadId));
  await expect.element(lastAnswer(threadId)).toBeVisible();
  await quiet();
  return app;
}

const goToThread = (router: AppRouter, threadId: ThreadId) => async () => {
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId },
    }),
  );
  await expect.element(lastAnswer(threadId)).toBeVisible();
};

async function measure(action: () => Promise<void>, skip?: string): Promise<RenderReport> {
  await quiet();
  startCounting(skip);
  await action();
  await quiet();
  return stopCounting();
}

// Commits are left out across several windows, and where frame batching splits a window's
// commits differently from run to run while its renders stay identical.
async function report(
  scenario: string,
  windows: ReadonlyArray<RenderReport>,
  { commits: countCommits = windows.length === 1 } = {},
) {
  const components: Record<string, number> = {};
  for (const window of windows) {
    for (const [name, count] of Object.entries(window.components)) {
      components[name] = (components[name] ?? 0) + count;
    }
  }
  const total = windows.reduce((sum, window) => sum + window.renders, 0);
  const commits = countCommits ? windows[0]!.commits : null;
  await commands.writeRenderReport(
    scenario,
    JSON.stringify({ commits, renders: total, components }),
  );
}

// A first mount loads lazy route chunks, fonts and the connection at varying times. The diff
// panel and settings load more chunks on first open (the T3 Connect sidebar, the terminal
// preview's renderer), which can land after a window has gone quiet, so the warm-up opens
// each once and lets it settle.
it("warm up", async () => {
  using _clock = frozenClock();
  const { screen, router } = await openThread(WARM);
  await using _app = screen;
  await document.fonts.ready;
  await quiet();
  await toggleDiff("open")();
  await quiet();
  await toggleDiff("close")();
  await quiet();
  await openSettings(router, "/settings/general")();
  await openSettings(router, "/settings/appearance")();
  await quiet();
});

it("app-mount-thread", async () => {
  using _clock = frozenClock();
  startCounting();
  await using _app = (await mountApp(threadPath(A))).screen;
  await expect.element(lastAnswer(A)).toBeVisible();
  await quiet();
  await report("app-mount-thread", [stopCounting()]);
});

it("app-stream-assistant-turn", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(LIVE)).screen;
  expect(isThreadSubscribed(LIVE)).toBe(true);
  const live = runningRun(LIVE, "live-run", HISTORY_TURNS + 1, "live-user");
  await act(async () => {
    await emitThreadEvent(LIVE, { type: "run.created", payload: live });
    await emitThreadEvent(LIVE, {
      type: "turn-item.updated",
      payload: userItem(LIVE, live.id, "live-user", HISTORY_TURNS * 2, "Continue"),
    });
  });
  await expect.element(page.getByText("Continue", { exact: true })).toBeVisible();
  const counted = await measure(async () => {
    let text = "";
    for (let delta = 0; delta < STREAM_DELTAS; delta++) {
      text += `word${delta}\n\n`;
      await act(() =>
        emitThreadEvent(LIVE, {
          type: "turn-item.updated",
          payload: assistantItem(
            LIVE,
            live.id,
            "live-assistant",
            HISTORY_TURNS * 2 + 1,
            text,
            true,
          ),
        }),
      );
      await eventSettled();
    }
    await expect
      .element(page.getByText(`word${STREAM_DELTAS - 1}`, { exact: false }))
      .toBeVisible();
  }, FRAME_TIMED);
  // Only the streaming row changes. The timeline renders for the new item and its layout, not
  // per delta, and history rows not at all.
  expect(counted.components.ConversationTimeline).toBeLessThanOrEqual(3);
  expect(counted.components.UserTimelineRow).toBeUndefined();
  expect(counted.components.AssistantTimelineRow).toBe(STREAM_DELTAS);
  // Each delta adds a paragraph, which renders it and, once, the block it just finished.
  expect(counted.components.MarkdownSource).toBe(2 * STREAM_DELTAS - 1);
  await report("app-stream-assistant-turn", [counted], { commits: false });
});

it("app-stream-tool-calls", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(TOOLS)).screen;
  const live = runningRun(TOOLS, "tools-run", HISTORY_TURNS + 1, "tools-user");
  const command = (index: number, status: "running" | "completed") => ({
    ...assistantItem(TOOLS, live.id, `command-${index}`, HISTORY_TURNS * 2 + 1 + index, ""),
    type: "command_execution" as const,
    input: `echo step-${index}`,
    status,
    completedAt: status === "running" ? null : QUESTION_AT,
  });
  await act(async () => {
    await emitThreadEvent(TOOLS, { type: "run.created", payload: live });
    await emitThreadEvent(TOOLS, {
      type: "turn-item.updated",
      payload: userItem(TOOLS, live.id, "tools-user", HISTORY_TURNS * 2, "Continue"),
    });
  });
  await expect.element(page.getByText("Continue", { exact: true })).toBeVisible();
  const counted = await measure(async () => {
    for (let index = 0; index < TOOL_CALLS; index++) {
      for (const status of ["running", "completed"] as const) {
        await act(() =>
          emitThreadEvent(TOOLS, { type: "turn-item.updated", payload: command(index, status) }),
        );
        await eventSettled();
      }
    }
  }, FRAME_TIMED);
  // The commands fold into one summary row, which keeps its icon while they come and go.
  expect(counted.components.ToolActivityIconView).toBe(1);
  await report("app-stream-tool-calls", [counted], { commits: false });
});

const terminalUpdate = (threadId: ThreadId, label: string, hasRunningSubprocess: boolean) =>
  act(() =>
    emitTerminalMetadata({
      type: "upsert",
      terminal: {
        threadId,
        terminalId: "default",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 42,
        exitCode: null,
        exitSignal: null,
        hasRunningSubprocess,
        label,
        updatedAt: "2026-03-18T09:01:00.000Z",
      },
    }),
  );

it("app-terminal-updates-in-other-thread", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(A)).screen;
  const running = page.getByTestId(`sidebar-terminal-status-${B}`);
  const counted = await measure(async () => {
    for (let update = 0; update < TERMINAL_UPDATES; update++) {
      await terminalUpdate(B, `command ${update}`, true);
    }
    await expect.element(running).toBeInTheDocument();
  });
  // Thread B's row marks a running terminal, so only the first update changes it.
  expect(counted.components.ChatView).toBeUndefined();
  expect(counted.components.SidebarThreadRow).toBe(1);
  await report("app-terminal-updates-in-other-thread", [counted]);
  await terminalUpdate(B, "zsh", false);
  await expect.element(running).not.toBeInTheDocument();
});

it("app-draft-terminal-labels", async () => {
  using _clock = frozenClock();
  const drafts = useComposerDraftStore.getState();
  const draftId = DraftId.make("draft-terminal");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  const draftThread = useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]!.threadId;
  await using _app = (await openThread(A)).screen;
  const other = await measure(async () => {
    for (let update = 0; update < TERMINAL_UPDATES; update++) {
      await terminalUpdate(B, `command ${update}`, false);
    }
  });
  expect(other.components.Sidebar).toBeUndefined();
  await report("app-draft-terminal-labels", [other]);
  // The draft is listed for its terminal, under the terminal's current label.
  await terminalUpdate(draftThread, "draft server", false);
  await expect.element(page.getByText("draft server")).toBeVisible();
  await terminalUpdate(draftThread, "draft tests", false);
  await expect.element(page.getByText("draft tests")).toBeVisible();
});

it("app-host-pressure-samples", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(A)).screen;
  const sample = (pressure: Partial<HostPressure>) =>
    act(() =>
      emitServerConfig({
        version: 1,
        type: "hostPressureUpdated",
        payload: { ...CALM_HOST_PRESSURE, ...pressure },
      }),
    );
  const counted = await measure(async () => {
    for (let index = 1; index <= PRESSURE_SAMPLES; index++) {
      await sample({ disk: "elevated", diskFreeBytes: index * 1024 ** 3 });
    }
  });
  // Nothing is severe, so the samples change nothing on screen.
  expect(counted.components.ChatView).toBeUndefined();
  expect(counted.components.ConversationTimeline).toBeUndefined();
  expect(counted.components.Sidebar).toBeUndefined();
  expect(counted.components.SidebarThreadRow).toBeUndefined();
  await report("app-host-pressure-samples", [counted]);
  await sample({
    memory: "severe",
    heaviestAgents: [{ threadId: B, agent: "codex", memoryBytes: 1024 ** 3, cpuCores: null }],
  });
  const culprit = page.getByTestId(`sidebar-host-pressure-${B}`);
  await expect.element(culprit).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Dismiss notice" })).toBeInTheDocument();
  await sample({});
  await expect.element(culprit).not.toBeInTheDocument();
});

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);

it("app-provider-status-checks", async () => {
  using _clock = frozenClock();
  __setClientSettingsForTests({ ...CLIENT_SETTINGS, threadDetailsItems: { usage: true } });
  using _settings = { [Symbol.dispose]: () => __setClientSettingsForTests(CLIENT_SETTINGS) };
  await using _app = (await openThread(A)).screen;
  const check = (minute: number, name = "GPT-5.4", usedPercent = 40) => {
    const checkedAt = `2026-03-18T08:${String(minute).padStart(2, "0")}:00.000Z`;
    return act(() =>
      emitServerConfig({
        version: 1,
        type: "providerStatuses",
        payload: {
          providers: [
            decodeProvider({
              ...CODEX_PROVIDER,
              checkedAt,
              models: CODEX_PROVIDER.models.map((model) =>
                model.slug === "gpt-5.4" ? { ...model, name } : model,
              ),
              usageLimits: {
                checkedAt,
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
              },
            }),
          ],
        },
      }),
    );
  };
  await check(0);
  await expect.element(page.getByRole("link", { name: "Weekly: 60% left" })).toBeVisible();
  const counted = await measure(async () => {
    for (let minute = 1; minute <= PROVIDER_CHECKS; minute++) await check(minute);
  });
  // Only the check times moved, and nothing in the chat shows them.
  expect(counted.components.ChatView).toBeUndefined();
  expect(counted.components.ConversationTimeline).toBeUndefined();
  await report("app-provider-status-checks", [counted]);
  await check(20, "GPT-5.4 Renamed");
  await expect.element(page.getByRole("button", { name: /^GPT-5\.4 Renamed/ })).toBeVisible();
  await check(21, "GPT-5.4 Renamed", 75);
  await expect.element(page.getByRole("link", { name: "Weekly: 25% left" })).toBeVisible();
  await act(() =>
    emitServerConfig({
      version: 1,
      type: "providerStatuses",
      payload: { providers: [decodeProvider(CODEX_PROVIDER)] },
    }),
  );
  await expect
    .element(page.getByRole("link", { name: "Weekly: 25% left" }))
    .not.toBeInTheDocument();
});

it("app-server-settings-updates", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(A)).screen;
  const counted = await measure(async () => {
    for (let index = 1; index <= SETTINGS_UPDATES; index++) {
      await act(() =>
        emitServerConfig({
          version: 1,
          type: "settingsUpdated",
          payload: {
            settings: { ...DEFAULT_SERVER_SETTINGS, addProjectBaseDirectory: `/projects/${index}` },
          },
        }),
      );
    }
  });
  // The sidebar reads only which machines have a config, not what is in it.
  expect(counted.components.Sidebar).toBeUndefined();
  expect(counted.components.SidebarThreadRow).toBeUndefined();
  // Links read the config when clicked, so finished replies hold still.
  expect(counted.components.AssistantTimelineRow).toBeUndefined();
  expect(counted.components.UserTimelineRow).toBeUndefined();
  expect(counted.components.EventRouter).toBeUndefined();
  await report("app-server-settings-updates", [counted]);
});

it("app-type-in-composer", async () => {
  using _clock = frozenClock();
  const { screen, router } = await openThread(A);
  await using _app = screen;
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  using _draft = {
    [Symbol.dispose]: () =>
      useComposerDraftStore.getState().setPrompt(scopeThreadRef(ENVIRONMENT_ID, A), ""),
  };
  const counted = await measure(async () => {
    await userEvent.type(editor, TYPED_TEXT);
    await expect.element(editor).toHaveTextContent(TYPED_TEXT);
  });
  // The footer controls show nothing of the prompt, so typing does not reach them.
  expect(counted.components.ComposerControlsBar).toBeUndefined();
  // The open thread's row shows no draft mark, so its draft does not reach the row.
  expect(counted.components.SidebarThreadRow).toBeUndefined();
  await report("app-type-in-composer", [counted]);
  // The draft fields they do show still reach them.
  const pickModel = (model: string) =>
    act(() =>
      useComposerDraftStore
        .getState()
        .setModelSelection(
          scopeThreadRef(ENVIRONMENT_ID, A),
          { instanceId: ProviderInstanceId.make("codex"), model },
          { explicit: true },
        ),
    );
  await expect.element(page.getByRole("button", { name: /^GPT-5\.4/ })).toBeVisible();
  await pickModel("gpt-5.5");
  await expect.element(page.getByRole("button", { name: /^GPT-5\.5/ })).toBeVisible();
  await pickModel("gpt-5.4");
  await expect.element(page.getByRole("button", { name: /^GPT-5\.4/ })).toBeVisible();
  const draftMark = page.getByTestId(`sidebar-draft-indicator-${A}`);
  await expect.element(draftMark).not.toBeInTheDocument();
  await goToThread(router, B)();
  await expect.element(draftMark).toBeInTheDocument();
  await goToThread(router, A)();
  await expect.element(draftMark).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent(TYPED_TEXT);
});

it("app-answer-question", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(QUESTION.id)).screen;
  const pick = await measure(async () => {
    await userEvent.click(page.getByRole("button", { name: /Incremental/ }));
    await expect.element(page.getByText("Which tests should I run?")).toBeVisible();
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const type = await measure(async () => {
    await userEvent.type(editor, TYPED_TEXT);
    await expect.element(editor).toHaveTextContent(TYPED_TEXT);
  });
  // Answers live in the composer; the chat view renders for the request, not its answers.
  expect(pick.components.ChatView).toBeUndefined();
  expect(type.components.ChatView).toBeUndefined();
  await report("app-answer-question", [pick, type]);
});

it("app-switch-thread", async () => {
  using _clock = frozenClock();
  const { screen, router } = await openThread(A);
  await using _app = screen;
  const windows = [await measure(goToThread(router, B)), await measure(goToThread(router, A))];
  // Only the rows losing and gaining the active highlight change.
  for (const window of windows) expect(window.components.SidebarThreadRow).toBe(2);
  await report("app-switch-thread", windows);
});

// A row reads whether a thread is open only when its PR badge is clicked, so opening a thread
// from a draft changes only the row that gains the highlight.
it("app-open-thread-from-draft", async () => {
  using _clock = frozenClock();
  const drafts = useComposerDraftStore.getState();
  const draftId = DraftId.make("draft-render");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  const { screen, router } = await mountApp(`/draft/${draftId}`);
  await using _app = screen;
  // The sidebar lists the project once the shell snapshot has arrived.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const counted = await measure(goToThread(router, A));
  expect(counted.components.SidebarThreadRow).toBe(1);
  await report("app-open-thread-from-draft", [counted], { commits: false });
});

// Through the diff.toggle shortcut, the same handler as the header's diff button.
const toggleDiff = (to: "open" | "close") => async () => {
  await userEvent.keyboard("{Control>}d{/Control}");
  const diff = page.getByRole("group", { name: "Diff layout" });
  if (to === "open") await expect.element(diff).toBeVisible();
  else await expect.element(diff).not.toBeInTheDocument();
};

it("app-toggle-diff-panel", async () => {
  using _clock = frozenClock();
  await using _app = (await openThread(A)).screen;
  const open = await measure(toggleDiff("open"));
  const close = await measure(toggleDiff("close"));
  await report("app-toggle-diff-panel", [open, close]);
});

const openSettings =
  (router: AppRouter, to: "/settings/general" | "/settings/appearance") => async () => {
    await act(() => router.navigate({ to }));
    // A section title from each page, since neither page has a heading that names it.
    const name = to === "/settings/general" ? "Time format" : "Interface";
    await expect.element(page.getByRole("heading", { name, exact: true })).toBeVisible();
    // Appearance highlights its code font preview off-thread, then attaches it in a shadow root.
    if (to === "/settings/appearance") {
      await vi.waitFor(
        () =>
          expect([...document.querySelectorAll("div")].some((node) => node.shadowRoot)).toBe(true),
        { interval: 100, timeout: 15_000 },
      );
    }
  };

it("app-open-settings", async () => {
  using _clock = frozenClock();
  const { screen, router } = await openThread(A);
  await using _app = screen;
  await report("app-open-settings", [await measure(openSettings(router, "/settings/general"))]);
});

it("app-switch-settings-section", async () => {
  using _clock = frozenClock();
  const { screen, router } = await openThread(A);
  await using _app = screen;
  await openSettings(router, "/settings/general")();
  await report("app-switch-settings-section", [
    await measure(openSettings(router, "/settings/appearance")),
  ]);
});

// ChatView reads only a few status fields, so changing file counts should not reach it.
// Keep git scenarios last: the status they leave cached adds renders to later scenarios.
it("app-git-file-counts-with-side-chat", async () => {
  using _clock = frozenClock();
  useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, WARM), SIDE_CHAT.id);
  await using _app = (await openThread(WARM)).screen;
  await expect.element(lastAnswer(SIDE_CHAT.id)).toBeVisible();
  const gitStatus = vcsEnvironment.status({
    environmentId: ENVIRONMENT_ID,
    input: { cwd: "/workspace/render" },
  });
  const local = (insertions: number, refName = "main") => ({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName,
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "src/app.ts", insertions, deletions: 0 }],
      insertions,
      deletions: 0,
    },
  });
  await act(() => emitVcsStatus({ _tag: "snapshot", local: local(0), remote: null }));
  const counted = await measure(async () => {
    for (let update = 1; update <= GIT_STATUS_UPDATES; update++) {
      await act(() => emitVcsStatus({ _tag: "localUpdated", local: local(update) }));
    }
    // Zero renders only counts if the last update arrived inside this window.
    await vi.waitFor(() => {
      const status = AsyncResult.getOrElse(appAtomRegistry.get(gitStatus), () => null);
      expect(status?.workingTree.insertions).toBe(GIT_STATUS_UPDATES);
    });
  });
  expect(counted.components.ChatView).toBeUndefined();
  // A field the chat view does read still reaches both chats.
  const branchSwitch = await measure(() =>
    act(() => emitVcsStatus({ _tag: "localUpdated", local: local(0, "feature") })),
  );
  expect(branchSwitch.components.ChatView).toBe(2);
  await report("app-git-file-counts-with-side-chat", [counted]);
});

// ChatView re-renders when the tree goes dirty or clean; the composer and side chat timeline should not.
it("app-git-status-updates-with-side-chat", async () => {
  using _clock = frozenClock();
  useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, WARM), SIDE_CHAT.id);
  await using _app = (await openThread(WARM)).screen;
  await expect.element(lastAnswer(SIDE_CHAT.id)).toBeVisible();
  const local = (insertions: number) => ({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: insertions % 2 === 1,
    workingTree: {
      files: [{ path: "src/app.ts", insertions, deletions: 0 }],
      insertions,
      deletions: 0,
    },
  });
  await act(() => emitVcsStatus({ _tag: "snapshot", local: local(0), remote: null }));
  const counted = await measure(async () => {
    for (let update = 1; update <= GIT_STATUS_UPDATES; update++) {
      await act(() => emitVcsStatus({ _tag: "localUpdated", local: local(update) }));
    }
  });
  expect(counted.components.ChatView).toBe(GIT_STATUS_UPDATES * 2);
  expect(counted.components.ChatComposer).toBeUndefined();
  expect(counted.components.ConversationTimeline).toBeUndefined();
  await report("app-git-status-updates-with-side-chat", [counted]);
});
