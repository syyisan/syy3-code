import * as Cause from "effect/Cause";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  childThreadInputs: [] as EnvironmentThreadShell[],
  switchRef: (async () => undefined) as (input: unknown) => Promise<unknown>,
  threadActions: {} as Record<string, unknown>,
  shell: null as unknown,
  markThreadRead: (() => undefined) as (target: unknown) => void,
  linkedOpen: "unavailable" as "unavailable" | "direct",
  detail: null as unknown,
  shellStatus: "empty",
}));

vi.mock(import("../../state/threads"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      threadAtom: (() => Atom.make(() => state.detail)) as never,
    },
  };
});

vi.mock(import("../../state/shell"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: (() => Atom.make(() => ({ status: state.shellStatus }))) as never,
    },
  };
});

vi.mock(import("../../state/linkedThreadView"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLinkedThreadOpen: async () => state.linkedOpen,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => state.threadActions) as never,
  useMarkThreadVisited: (() => () => undefined) as never,
  useMarkThreadRead: (() => state.markThreadRead) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useChildThreadInputs: (() => state.childThreadInputs) as never,
  readThreadShell: (() => state.shell) as never,
  waitForThreadShell: (async () => undefined) as never,
}));

import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { ToastProvider } from "../ui/toast";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useThreadLifecycle } from "./useThreadLifecycle";

const environmentId = EnvironmentId.make("environment:test");

function setup() {
  state.childThreadInputs = [];
  state.switchRef = async () => undefined;
  state.threadActions = {};
  state.shell = null;
  state.markThreadRead = () => undefined;
  state.linkedOpen = "unavailable";
  state.detail = null;
  state.shellStatus = "empty";
}

function threadInput(threadId: string, branch: string) {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  const thread = {
    id: ref.threadId,
    environmentId,
    branch,
    worktreePath: null,
    lineage: { parentThreadId: null },
  };
  return {
    routeThreadKey: scopedThreadKey(ref),
    activeThread: thread as never,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: { threadBranch: branch, currentBranch: "main" },
  };
}

type ThreadInput = ReturnType<typeof threadInput>;
type Shortcuts = ReturnType<typeof useThreadLifecycle>["shortcuts"];

it.each([
  { remote: true, approval: false, link: "Open question" },
  { remote: true, approval: false, link: "Child" },
  { remote: true, approval: true, link: "Open approval" },
  { remote: false, approval: false, link: "Open question" },
])("opens the child where it runs ($remote, $link)", async ({ remote, approval, link }) => {
  setup();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const parent = threadInput("parent", "main");
  const childEnvironmentId = remote ? EnvironmentId.make("remote") : environmentId;
  state.childThreadInputs = [
    {
      id: ThreadId.make("child"),
      environmentId: childEnvironmentId,
      title: "Child",
      hasPendingApprovals: approval,
      lineage: { sideChat: false },
    } as EnvironmentThreadShell,
  ];
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
    />,
    { router: "/environment:test/parent" },
  );
  await screen.getByRole("button", { name: link, exact: true }).click();
  // A child of this environment opens beside its parent; the panel cannot show another's.
  await vi.waitFor(() => {
    const panel = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parent.activeThreadRef,
    );
    expect(panel.surfaces).toEqual(
      remote ? [] : [{ id: "thread:child", kind: "thread", threadId: ThreadId.make("child") }],
    );
    expect(panel.activeSurfaceId).toBe(remote ? null : "thread:child");
    expect(screen.router?.state.location.pathname).toBe(
      remote ? "/remote/child" : "/environment:test/parent",
    );
  });
});

it.each([
  // Where this thread came from needed no link back, so its own page asks to connect.
  { related: "delegator", pathname: "/remote/delegator" },
  { related: "answerer", pathname: "/remote/answerer" },
  { related: "stopper", pathname: "/remote/stopper" },
  // Any other thread there was reached over a link that is gone, which the read-only view says.
  { related: "other", pathname: "/linked/environment%3Atest/remote/other" },
])("opens $related in an environment that is out of reach", async ({ related, pathname }) => {
  setup();
  const remote = EnvironmentId.make("remote");
  const thread = threadInput("child", "main");
  const from = (id: string) => ({ environmentId: remote, threadId: ThreadId.make(id) });
  state.detail = {
    projection: {
      thread: {},
      messages: [],
      visibleTurnItems: [
        { item: { type: "user_input_request", answeredBy: from("answerer") } },
        { item: { type: "run_interrupt_request", stoppedBy: from("stopper") } },
      ],
    },
  };
  await using screen = await render(
    <RestoreBranchHarness
      thread={{
        ...thread,
        activeThread: {
          ...(thread.activeThread as object),
          delegatedFrom: {
            environmentId: remote,
            threadId: ThreadId.make("delegator"),
            title: "Delegator",
          },
        } as never,
      }}
      currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      related={scopeThreadRef(remote, ThreadId.make(related))}
    />,
    { router: "/environment:test/child" },
  );
  await screen.getByRole("button", { name: "Open related" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
});

it.each([
  // Shells leave archived threads out; only a deleted one has no title either.
  { thread: "archived", titles: { other: "Archived" }, pathname: "/environment%3Atest/other" },
  { thread: "deleted", titles: {}, pathname: "/environment:test/child" },
])("asks for the title of a thread the shell lacks: $thread", async ({ titles, pathname }) => {
  setup();
  state.linkedOpen = "direct";
  state.shellStatus = "live";
  const read = vi.fn(async (_input: unknown) => ({ _tag: "Success", value: titles }));
  state.switchRef = read;
  const thread = threadInput("child", "main");
  await using screen = await render(
    <ToastProvider>
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        related={scopeThreadRef(environmentId, ThreadId.make("other"))}
      />
    </ToastProvider>,
    { router: "/environment:test/child" },
  );
  await screen.getByRole("button", { name: "Open related" }).click();
  await vi.waitFor(() =>
    expect(read).toHaveBeenCalledWith({ environmentId, input: { threadIds: ["other"] } }),
  );
  const gone = page.getByText("This thread is no longer available");
  if (pathname.endsWith("/child")) await expect.element(gone).toBeVisible();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
  if (!pathname.endsWith("/child")) await expect.element(gone).not.toBeInTheDocument();
});

function RestoreBranchHarness(props: {
  readonly thread: ThreadInput;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly refreshGitStatus: () => void;
  readonly focusComposer: () => void;
  readonly shell?: EnvironmentThreadShell;
  readonly onShortcuts?: (shortcuts: Shortcuts) => void;
  readonly related?: ScopedThreadRef;
  readonly resetLocalDispatch?: () => void;
  readonly setThreadError?: (threadId: ThreadId | null, error: string | null) => void;
}) {
  const lifecycle = useThreadLifecycle({
    ...props.thread,
    environmentId,
    currentRouteThreadKeyRef: props.currentRouteThreadKeyRef,
    canOperateThread: true,
    clientSettingsHydrated: true,
    activeThreadShell: props.shell ?? null,
    threadDriver: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: props.shell ? ({} as never) : null,
    runtimeMode: "full-access" as never,
    isWorking: false,
    runIsLive: false,
    pendingBackgroundTasks: [{ taskId: "background-command", kind: "command" }] as never,
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: props.refreshGitStatus },
    composerRef: {
      current: {
        focusAtEnd: props.focusComposer,
        getSendContext: () => ({ providerAvailable: true, selectedModelSelection: null }),
      },
    } as never,
    composerDraftTarget: { kind: "thread", ref: props.thread.activeThreadRef } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: props.setThreadError ?? (() => undefined),
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: props.resetLocalDispatch ?? (() => undefined),
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
  });
  props.onShortcuts?.(lifecycle.shortcuts);
  return (
    <>
      {lifecycle.childInputNow?.description}
      {lifecycle.childInputNow?.actions}
      {lifecycle.workNow?.actions}
      <button
        type="button"
        disabled={lifecycle.isRestoringThreadBranch}
        onClick={lifecycle.handleSwitchCheckoutToThreadStable}
      >
        {lifecycle.isRestoringThreadBranch ? "Restoring..." : "Restore branch"}
      </button>
      {props.related ? (
        <button
          type="button"
          onClick={() =>
            void lifecycle.onOpenRelatedThreadStable(
              props.related!.threadId,
              props.related!.environmentId,
            )
          }
        >
          Open related
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => void lifecycle.sendStandaloneCommand("/goal clear", "Failed")}
      >
        Clear goal
      </button>
    </>
  );
}

it.each(["a", "b", "navigation"] as const)(
  "isolates restore completion and queued focus for %s",
  async (scenario) => {
    const first = scenario === "b" ? "b" : "a";
    setup();
    const completions: Array<(result: unknown) => void> = [];
    const switchRef = vi.fn(() => new Promise<unknown>((resolve) => completions.push(resolve)));
    state.switchRef = switchRef;
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const refreshGitStatus = vi.fn();
    const focusComposer = vi.fn();
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={refreshGitStatus}
        focusComposer={focusComposer}
      />
    );
    await using screen = await render(harness(threadA));
    const focusFrames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      focusFrames.push(callback);
      return 0;
    });

    await page.getByRole("button", { name: "Restore branch" }).click();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    await page.getByRole("button", { name: "Restore branch" }).click();
    expect(switchRef).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { cwd: "/repo", refName: "feature-b" } }),
    );

    // Back on thread A, its own restore is still pending, so it can't start a second one.
    currentRouteThreadKeyRef.current = threadA.routeThreadKey;
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));

    const completed = first === "a" ? threadA : threadB;
    const pending = first === "a" ? threadB : threadA;
    currentRouteThreadKeyRef.current = pending.routeThreadKey;
    await screen.rerender(harness(pending));
    completions[first === "a" ? 0 : 1]!({
      _tag: "Success",
      value: { refName: completed.localCheckoutBranchMismatch.threadBranch },
    });
    await vi.waitFor(() => expect(refreshGitStatus).toHaveBeenCalledOnce());
    expect(focusComposer).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(switchRef).toHaveBeenCalledTimes(2);

    completions[first === "a" ? 1 : 0]!({
      _tag: "Success",
      value: { refName: pending.localCheckoutBranchMismatch.threadBranch },
    });
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    expect(refreshGitStatus).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
    expect(focusFrames).toHaveLength(1);
    if (scenario === "navigation") {
      currentRouteThreadKeyRef.current = completed.routeThreadKey;
      await screen.rerender(harness(completed));
    }
    focusFrames[0]!(0);
    expect(focusComposer).toHaveBeenCalledTimes(scenario === "navigation" ? 0 : 1);
  },
);

it.each(["Success", "Failure"] as const)(
  "keeps background stop requests per thread after %s",
  async (outcome) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    await screen.rerender(harness(threadB));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    completions[0]!(
      outcome === "Success"
        ? { _tag: "Success", value: undefined }
        : { _tag: "Failure", cause: Cause.fail(new Error("stop failed")) },
    );
    if (outcome === "Success") {
      await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    } else {
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    }
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    expect(state.switchRef).toHaveBeenCalledTimes(2);
    completions[1]!({ _tag: "Success", value: undefined });
  },
);

it("leaves settle, pin, and regenerate-title shortcuts alone while a menu is open", async () => {
  setup();
  const settleThread = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const pinThread = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const atomCommand = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  state.switchRef = atomCommand;
  state.threadActions = { settleThread, pinThread };
  const thread = threadInput("thread:a", "main");
  let shortcuts: Shortcuts | undefined;
  await using screen = await render(
    <>
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        shell={{ id: thread.activeThreadId, environmentId } as EnvironmentThreadShell}
        onShortcuts={(latest) => (shortcuts = latest)}
      />
      <Menu>
        <MenuTrigger render={<button type="button" />}>Actions</MenuTrigger>
        <MenuPopup>
          <MenuItem>Item</MenuItem>
        </MenuPopup>
      </Menu>
    </>,
  );
  const run = (command: "thread.settle" | "thread.pin" | "thread.regenerateTitle") =>
    shortcuts![command]({ event: new KeyboardEvent("keydown"), terminalFocusOwner: null });

  await userEvent.click(screen.getByRole("button", { name: "Actions" }));
  await expect.element(page.getByRole("menu")).toBeVisible();
  expect(run("thread.settle")).toBe(false);
  expect(run("thread.pin")).toBe(false);
  expect(run("thread.regenerateTitle")).toBe(false);
  expect(settleThread).not.toHaveBeenCalled();
  expect(pinThread).not.toHaveBeenCalled();
  expect(atomCommand).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  run("thread.pin");
  expect(pinThread).toHaveBeenCalledOnce();
});

it("toggles read only once the latest result is in", async () => {
  setup();
  const markThreadUnread = vi.fn();
  const markThreadRead = vi.fn();
  state.threadActions = { markThreadUnread };
  state.markThreadRead = markThreadRead;
  const thread = threadInput("thread:a", "main");
  const show = (lastVisitedAt: string, status: "completed" | "running") => {
    state.shell = {
      id: thread.activeThreadId,
      environmentId,
      lastVisitedAt,
      latestRun: {
        status,
        completedAt: status === "completed" ? "2026-12-01T10:00:00.000Z" : null,
      },
      runtime: null,
    };
  };
  let shortcuts: Shortcuts | undefined;
  await using _screen = await render(
    <RestoreBranchHarness
      thread={thread}
      currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      onShortcuts={(latest) => (shortcuts = latest)}
    />,
  );
  const toggle = (init?: KeyboardEventInit) =>
    shortcuts!["thread.toggleRead"]({
      event: new KeyboardEvent("keydown", init),
      terminalFocusOwner: null,
    });

  show("2026-12-01T09:00:00.000Z", "completed");
  toggle();
  expect(markThreadRead).toHaveBeenCalledExactlyOnceWith(thread.activeThreadRef);
  show("2026-12-01T11:00:00.000Z", "completed");
  toggle();
  toggle({ repeat: true });
  expect(markThreadUnread).toHaveBeenCalledExactlyOnceWith(thread.activeThreadRef);

  show("2026-12-01T09:00:00.000Z", "running");
  expect(toggle()).toBe(false);
  expect(markThreadRead).toHaveBeenCalledOnce();
  expect(markThreadUnread).toHaveBeenCalledOnce();
});

it.each([
  { switchThread: false, resets: 1 },
  { switchThread: true, resets: 0 },
])(
  "a failed goal command resets the local send only on its own thread (switch: $switchThread)",
  async ({ switchThread, resets }) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const resetLocalDispatch = vi.fn();
    const setThreadError = vi.fn();
    const threadA = threadInput("thread:a", "main");
    const threadB = threadInput("thread:b", "main");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        resetLocalDispatch={resetLocalDispatch}
        setThreadError={setThreadError}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Clear goal" }).click();
    await vi.waitFor(() => expect(completions).toHaveLength(1));
    if (switchThread) {
      // ChatView stays mounted, so thread B's own send shares this local dispatch state.
      currentRouteThreadKeyRef.current = threadB.routeThreadKey;
      await screen.rerender(harness(threadB));
    }
    completions[0]!({ _tag: "Failure", cause: Cause.fail(new Error("clear failed")) });
    await vi.waitFor(() =>
      expect(setThreadError).toHaveBeenLastCalledWith(threadA.activeThreadId, "clear failed"),
    );
    expect(resetLocalDispatch).toHaveBeenCalledTimes(resets);
  },
);

it.each(["thread.settle", "thread.pin"] as const)(
  "does not toggle back when the %s shortcut is held down",
  async (command) => {
    setup();
    const unsettle = vi.fn(async () => ({ _tag: "Success", value: undefined }));
    state.switchRef = unsettle;
    const settleThread = vi.fn(async () => ({ _tag: "Success", value: undefined }));
    const pinThread = vi.fn(async () => ({ _tag: "Success", value: undefined }));
    const confirmAndUnpinThread = vi.fn(async () => ({ _tag: "Success", value: undefined }));
    state.threadActions = { settleThread, pinThread, confirmAndUnpinThread };
    const thread = threadInput("thread:a", "main");
    let shortcuts: Shortcuts | undefined;
    const harness = (shell: Partial<EnvironmentThreadShell>) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        shell={{ id: thread.activeThreadId, environmentId, ...shell } as EnvironmentThreadShell}
        onShortcuts={(latest) => (shortcuts = latest)}
      />
    );
    await using screen = await render(harness({}));
    const press = (repeat: boolean) =>
      shortcuts![command]({
        event: new KeyboardEvent("keydown", { key: "s", shiftKey: true, repeat }),
        terminalFocusOwner: null,
      });
    expect(press(false)).toBeUndefined();
    await screen.rerender(
      harness(
        command === "thread.settle"
          ? { settledOverride: "settled" }
          : { pinnedAt: "2026-01-01T00:00:00.000Z" },
      ),
    );
    // The key is still held, so the browser keeps sending repeats; they are consumed only.
    expect(press(true)).toBeUndefined();
    expect(command === "thread.settle" ? settleThread : pinThread).toHaveBeenCalledOnce();
    expect(unsettle).not.toHaveBeenCalled();
    expect(confirmAndUnpinThread).not.toHaveBeenCalled();
  },
);
