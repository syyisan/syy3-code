import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  IssueTrackerKind,
  EventId,
  MessageId,
  ProjectId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  SIDE_CHAT_BUSY_REFUSAL,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type IssueDetail,
  type IssueRef,
  type OrchestrationV2Subagent,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadIssueLink,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent, type Locator } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { useClosedViewStore } from "~/closedViewStore";
import { openCommandPalette } from "~/commandPaletteBus";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import {
  DraftId,
  readComposerDraftPrompt,
  subscribeMovedComposerDrafts,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { resetConfirmDialogForTests } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { isMacPlatform } from "~/lib/utils";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  hasPendingAssetUrl,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  withReadyCheckpoints,
  threadWithQuestion,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

/** Boots the whole app at `path`, with onboarding done. Install the fake environment first. */
async function openApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function installStylesheet() {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  using _style = installStylesheet();
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "#123",
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    {
      ...linked,
      issues: [issue],
      pullRequests: [
        {
          host: "github.com",
          repository: "example/app",
          number: 124,
          url: "https://github.com/example/app/pull/124",
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...issueRef, key: isCompleted ? completed.key : issue.key });
    return Effect.succeed({
      ...(isCompleted ? completed : issue),
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: isCompleted
        ? []
        : ["Alex Chen", "Jules Park", "Maya Ito", "Kit Ross"].map((name) => ({
            login: name.split(" ")[0]!.toLowerCase(),
            name,
            avatarUrl: null,
          })),
      labels: [],
      commentCount: 3,
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: !isCompleted,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: isCompleted
        ? ""
        : Array.from({ length: 40 }, (_, index) => `Reproduction step ${index + 1}`).join("\n\n"),
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: isCompleted
        ? []
        : [
            {
              repository: "example/app",
              number: 124,
              url: "https://github.com/example/app/pull/124",
              title: "Fix keyboard shortcuts",
              state: "open",
              isDraft: false,
              closesIssue: false,
            },
          ],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("span")).toHaveClass(/text-emerald-600/);
  expect(badge.element()).toHaveTextContent("123");
  expect(badge.element()).not.toHaveTextContent("#");
  const prBadge = page.getByRole("link", { name: "PR #124, status pending" });
  await expect.element(prBadge).toHaveTextContent("124");
  for (const control of [badge, prBadge]) {
    expect(control.element().querySelector("span")).toHaveClass(
      "contents",
      "text-xs",
      "tabular-nums",
    );
  }
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("span")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect
    .element(
      issueRow.getByRole("img", {
        name: "Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross",
      }),
    )
    .toBeVisible();
  await issueRow.getByRole("img", { name: /^Assignees:/ }).hover();
  await expect
    .element(page.getByText("Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross"))
    .toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  // Linear does not share its host with the pull request, so the row opens the pull request's own URL.
  const linkedPr = page.getByRole("link", { name: /Fix keyboard shortcuts/ });
  const issueScroller = () =>
    linkedPr.element().closest<HTMLElement>("[data-pull-request-summary-scroll]")!;
  const prRow = await linkedPr.findElement();
  await expect.element(page.getByText("Reproduction step 40", { exact: true })).toBeVisible();
  prRow.scrollIntoView({ block: "center" });
  const issueScrollTop = issueScroller().scrollTop;
  expect(issueScrollTop).toBeGreaterThan(0);
  await userEvent.click(page.getByRole("link", { name: /^PR #124,/ }).first());
  // While the pull request panel loads, the issue is only hidden and would keep its own scroll.
  await vi.waitFor(() => expect(prRow.isConnected).toBe(false), { timeout: 10_000 });
  await userEvent.click(page.getByRole("button", { name: issue.key, exact: true }));
  await vi.waitFor(() => expect(issueScroller().scrollTop).toBe(issueScrollTop));
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await expect
    .element(
      page.getByRole("region", { name: "Thread details" }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
});

it("leaving for a new draft while a stashed file is checked keeps the stash entry", async () => {
  const thread = threadWithHistory("thread-stash-leave", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-leave",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Review these notes",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
  });
  const draftId = DraftId.make("draft-stash-leave");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-stash-leave-draft"),
    });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-leave.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The user opens a new draft while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await router.navigate({ to: `/draft/${draftId}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-leave.")).not.toBeInTheDocument();
  await answerAssetUrls();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // With one entry, the stash shortcut in an empty composer restores it.
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await vi.waitFor(async () => {
    await answerAssetUrls();
    expect(editor.element().textContent).toContain("Review these notes");
  });
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.prompt ?? "",
  ).toBe("");
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it.each([false, true])(
  "reports a first send that stopped after leaving (edited: %s)",
  async (edited) => {
    using _environment = installFakeEnvironment([]);
    const workspace = Promise.withResolvers<{
      envMode: "local" | "worktree";
      startFromOrigin: boolean;
    }>();
    // A worktree launch waits for the project's layout commands.
    using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    const draftId = DraftId.make(`draft-leave-after-send-${edited}`);
    const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
    const other = threadWithHistory("leave-after-send-other", 1);
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
      threadId: ThreadId.make(`thread-leave-after-send-${edited}`),
      envMode: "local",
    });
    using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
      Effect.succeed({
        refs: [],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      }),
    );
    const launch = vi.fn(() => Effect.never);
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
    await using app = await openApp(`/draft/${draftId}`);
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      { envMode: "local", startFromOrigin: false },
      workspace.promise,
    );
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
    await userEvent.click(editor);
    await insertText("send after leaving");
    await userEvent.keyboard("{Enter}");
    if (edited) await insertText(" with a late edit");
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await vi.waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
    );
    workspace.resolve({ envMode: "worktree", startFromOrigin: false });
    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
    await expect
      .element(editor)
      .toHaveTextContent(edited ? "send after leaving with a late edit" : "send after leaving");
    expect(launch).not.toHaveBeenCalled();

    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
  },
);

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it("sends a first worktree message once with the default ref after the branch list arrives", async () => {
  // Its own project, since the branch list of the shared one may already be cached.
  const projectId = ProjectId.make("project-first-worktree");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: projectId, title: "first-worktree" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-first-worktree-send");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, projectId), draftId, {
      envMode: "worktree",
      environmentSelection: "manual",
    });
  useComposerDraftStore.getState().setPrompt(draftId, "Check this");
  const refs = Promise.withResolvers<VcsListRefsResult>();
  const readRefs = vi.fn(() => Effect.promise(() => refs.promise));
  using _refs = answerRpc(WS_METHODS.vcsListRefs, readRefs);
  using _status = answerRpc(WS_METHODS.subscribeVcsStatus, () =>
    Stream.make({
      _tag: "snapshot",
      local: {
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: "feature",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      },
      remote: null,
    }).pipe(Stream.concat(Stream.never)),
  );
  using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check this");
  await vi.waitFor(() => expect(readRefs).toHaveBeenCalledOnce());
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}{Enter}");
  expect(launch.calls).toEqual([]);
  await act(() =>
    refs.resolve({
      refs: [
        { name: "feature", current: true, isDefault: false, worktreePath: null },
        { name: "trunk", current: false, isDefault: true, worktreePath: null },
      ],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 2,
    }),
  );
  await vi.waitFor(() =>
    expect(launch.calls).toEqual([
      expect.objectContaining({
        workspaceStrategy: { type: "worktree", baseRef: "trunk" },
      }),
    ]),
  );
  expect(readRefs).toHaveBeenCalledOnce();
  launch.release();
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

const PASTED_PICTURE = '<img src="https://example.com/shot.png">';
it.each([
  { kind: "beside the picture", html: "thread-and-picture" },
  { kind: "and only the picture in its HTML", html: "picture" },
] as const)(
  "pasting a chat message with a thread link $kind keeps the text, chip and picture",
  async ({ html }) => {
    const thread = threadWithHistory(`paste-${html}-target`, 1);
    const linked = threadWithHistory(`paste-${html}-source`, 1);
    using _environment = installFakeEnvironment([thread, linked]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    const url = `https://app.t3.codes/threads/${ENVIRONMENT_ID}/${linked.id}`;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", `See ${url}`);
    clipboardData.setData(
      "text/html",
      html === "picture"
        ? PASTED_PICTURE
        : `<p>See <a href="${url}">${linked.title}</a></p>${PASTED_PICTURE}`,
    );
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    await vi.waitFor(() => expect(editor.element().textContent).toMatch(/^See \S/));
    await expect
      .element(editor.getByRole("link"))
      .toHaveAttribute("href", `/${ENVIRONMENT_ID}/${linked.id}`);
    const preview = page.getByRole("button", { name: "Preview shot.png", exact: true });
    await vi.waitFor(() => expect(preview.elements()).toHaveLength(1));
    await expect.element(preview).toBeEnabled();
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it.each([
  { switchThread: false, name: "focuses its own draft" },
  { switchThread: true, name: "leaves the focus of the chat opened since alone" },
])("an image picked before it finishes preparing $name", async ({ switchThread }) => {
  const thread = threadWithHistory(`late-pick-${switchThread}`, 1);
  const other = threadWithHistory(`late-pick-other-${switchThread}`, 1);
  using _environment = installFakeEnvironment([thread, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const compressed = Promise.withResolvers<void>();
  compression.gate = compressed.promise;
  using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const input = document.querySelector<HTMLInputElement>(
    '[data-chat-composer-form] input[type="file"]',
  )!;
  const picked = new DataTransfer();
  picked.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  input.files = picked.files;
  await act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  if (switchThread) {
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  }
  const outside = document.createElement("button");
  document.body.append(outside);
  using _outside = { [Symbol.dispose]: () => outside.remove() };
  outside.focus();

  compressed.resolve();
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
        ?.images,
    ).toHaveLength(1),
  );
  const editor = page.getByTestId("composer-editor");
  if (switchThread) {
    // Intake settles in the microtasks after the image joins its draft.
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(outside);
  } else {
    await expect.element(editor).toHaveFocus();
  }
});

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = withReadyCheckpoints(threadWithHistory("diff-selection-a", 1));
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), aRef)).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: upstream issue `52584`, "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  expect(document.activeElement).not.toBe(composer.element());

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).not.toBe(composer.element());
});

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- A slow CI runner stretches this whole-app test past 15 s; there is no hidden wait.
it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  // One collection occasionally spares a structure that a heap snapshot shows nothing holds. The
  // next one takes it, while a structure the app still holds survives any number.
  await cdp().send("HeapProfiler.collectGarbage");
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
}, 60_000);

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Meta>}t{/Meta}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("Cmd+W closes the selected right-panel tabs together", async () => {
  await page.viewport(1280, 800);
  // Unstyled, loading content moves the tabs, and one that moves mid-press gets no click.
  using _style = installStylesheet();
  const thread = threadWithHistory("thread-close-selected-tabs", 1);
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.openFile(threadRef, "notes.md");
  panels.openFile(threadRef, "routes.ts");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const tab = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(tab("notes.md"), { modifiers: ["Shift"] });
  await expect.element(tab("notes.md")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("notes.md")).not.toBeInTheDocument();
  await expect.element(tab("routes.ts")).not.toBeInTheDocument();
  await expect.element(tab("Diff")).toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("Diff")).not.toBeInTheDocument();
});

// The details panel lists side chats by the same title, so count only the panel's tab strip.
const openSideChatTabs = () =>
  [...document.querySelectorAll("[data-right-panel-tab-list] button")].filter(
    (button) => button.textContent === "Side chat",
  ).length;

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, otherSide.id);
  useRightPanelStore.getState().openThread(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  const tabs = page.elementLocator(document.querySelector("[data-right-panel-tab-list]")!);
  await userEvent.click(tabs.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(tabs.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
});

it.each(["completed", "running", "waiting", "queued"] as const)(
  "side chat promotion with a %s turn",
  async (status) => {
    const parent = threadWithHistory(`promote-parent-${status}`, 1);
    const history = threadWithHistory(`promote-side-${status}`, 1);
    const side = {
      ...history,
      sideChatOf: parent.id,
      ...(status === "completed"
        ? { olderSettled: true as const }
        : { runs: history.runs.map((run) => ({ ...run, status, completedAt: null })) }),
    };
    await page.viewport(1400, 900);
    using _environment = installFakeEnvironment([parent, side], { acceptCommands: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
    useRightPanelStore.getState().openThread(parentRef, side.id);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const promote = screen.getByRole("button", { name: "Promote to thread" });
    if (status !== "completed") {
      await expect.element(promote).toBeDisabled();
      return;
    }
    await userEvent.click(promote);
    await expect.poll(() => router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${side.id}`);
    await expect.element(screen.getByTestId("side-thread-pane")).not.toBeInTheDocument();
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: side.id,
        promoteSideChat: true,
      }),
    );
  },
);

const unknownRefusal = "Thread side chat was deleted on another device.";

it.each([
  {
    name: "an unfinished turn in the client's words",
    reason: SIDE_CHAT_BUSY_REFUSAL,
    shown: "Wait for the side chat's turn to finish, then try again.",
  },
  { name: "any other reason as the server gave it", reason: unknownRefusal, shown: unknownRefusal },
])("a refused side chat promotion explains $name", async ({ reason, shown }) => {
  const key = reason === unknownRefusal ? "unknown" : "unfinished";
  const parent = threadWithHistory(`promote-refused-parent-${key}`, 1);
  const side = {
    ...threadWithHistory(`promote-refused-side-${key}`, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side], {
    acceptCommands: true,
    holdCommand: (command) =>
      command.type === "thread.metadata.update" && command.promoteSideChat === true,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, parent.id), side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await userEvent.click(screen.getByRole("button", { name: "Promote to thread" }));
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.metadata.update", promoteSideChat: true }),
    ),
  );
  await rejectPendingCommand(reason);

  await expect.element(page.getByText("Could not promote the side chat")).toBeVisible();
  await expect.element(page.getByText(shown)).toBeVisible();
  if (shown !== reason) await expect.element(page.getByText(reason)).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("side-thread-pane")).toBeVisible();
});

it("a subagent tab names it in its own header above the read-only bar", async () => {
  const parent = threadWithHistory("subagent-parent", 1);
  const subagent = {
    ...threadWithHistory("subagent-child", 1),
    providerSubagentOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, subagent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, subagent.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const pane = screen.getByTestId("side-thread-pane");
  await expect.element(pane.getByRole("heading", { name: subagent.title })).toBeVisible();
  await expect.element(pane.getByText("Runs on its own")).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${subagent.title}`, exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
});

const SUBAGENT_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

/** Reports a subagent on its parent's stream; the child thread itself comes from a fake thread. */
const reportSubagent = (
  parent: FakeThread,
  child: FakeThread,
  status: OrchestrationV2Subagent["status"],
) =>
  emitThreadEvent(parent.id, {
    type: "subagent.updated",
    payload: {
      id: NodeId.make(`node-${child.id}`),
      threadId: parent.id,
      runId: parent.runs[0]!.id,
      parentNodeId: NodeId.make(`node-${parent.id}`),
      origin: "provider_native",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: child.id,
      nativeTaskRef: null,
      prompt: "Look around",
      title: child.title,
      model: "gpt-5.4",
      status,
      result: null,
      startedAt: SUBAGENT_AT,
      completedAt: status === "completed" ? SUBAGENT_AT : null,
      updatedAt: SUBAGENT_AT,
    },
  });

// The shell loaded by the file's first test stays; a family read serves children added later.
const familyChild = (name: string, of: Partial<FakeThread>) => ({
  ...threadWithHistory(name, 1),
  ...of,
  olderSettled: true as const,
});

const activeSurfaceOf = (threadId: ThreadId) => {
  const panel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(ENVIRONMENT_ID, threadId),
  );
  return panel.isOpen ? panel.activeSurfaceId : null;
};

it("lists running and finished subagents, opens each, and stays closed until a new one starts", async () => {
  const parent = threadWithHistory("subagents-parent", 1);
  const worker = familyChild("subagents-worker", { providerSubagentOf: parent.id });
  const scout = familyChild("subagents-scout", { providerSubagentOf: parent.id });
  const later = familyChild("subagents-later", { providerSubagentOf: parent.id });
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, worker, scout, later]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    proactivePanelsEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();

  await reportSubagent(parent, scout, "completed");
  await reportSubagent(parent, worker, "running");
  const panel = screen.getByTestId("thread-subagents-panel");
  await expect.element(panel).toBeVisible();
  const pane = screen.getByTestId("side-thread-pane");
  for (const child of [worker, scout]) {
    await userEvent.click(panel.getByRole("button", { name: new RegExp(child.title) }));
    await expect.element(pane.getByRole("heading", { name: child.title })).toBeVisible();
    await expect.element(pane.getByText(`Answer 0 for ${child.id}.`)).toBeVisible();
    await userEvent.click(pane.getByRole("button", { name: "Back to subagents" }));
    await expect.element(panel).toBeVisible();
  }

  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, parent.id)));
  await reportSubagent(parent, worker, "completed");
  await reportSubagent(parent, worker, "running");
  await expect.element(panel).not.toBeInTheDocument();
  expect(activeSurfaceOf(parent.id)).toBeNull();

  await reportSubagent(parent, later, "running");
  await expect.element(panel.getByRole("button", { name: new RegExp(later.title) })).toBeVisible();
});

it("opens the panel for finished tasks that only the family read returns", async () => {
  const task = (name: string, title: string) => ({
    id: NodeId.make(`node-${name}`),
    runId: null,
    parentNodeId: NodeId.make("node-earlier"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    title,
    model: "gpt-5.4",
    status: "completed" as const,
    startedAt: SUBAGENT_AT,
    completedAt: SUBAGENT_AT,
    updatedAt: SUBAGENT_AT,
  });
  const parent: FakeThread = {
    ...threadWithHistory("subagents-unloaded-parent", 1),
    settledDelegations: [
      {
        ...task("remote", "Remote review"),
        origin: "app_owned",
        remoteChild: {
          environmentId: EnvironmentId.make("environment-unlinked"),
          threadId: ThreadId.make("remote-review"),
          label: "Office",
        },
      },
      { ...task("native", "Native scan"), origin: "provider_native" },
    ],
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    proactivePanelsEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();

  await act(() => openCommandPalette({ query: "Show subagents" }));
  const command = page.getByRole("option", { name: /Show subagents/ });
  await expect.element(command).not.toHaveAttribute("aria-disabled", "true");
  // Old finished work never opens the panel by itself.
  expect(activeSurfaceOf(parent.id)).toBeNull();
  await userEvent.click(command);
  const panel = screen.getByTestId("thread-subagents-panel");
  await expect.element(panel.getByText("Remote review")).toBeVisible();
  await expect.element(panel.getByText("Native scan")).toBeVisible();

  // The + menu offers the panel again after its tab closes.
  await act(() => {
    const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
    useRightPanelStore.getState().closeSurface(parentRef, "subagents");
    useRightPanelStore.getState().open(parentRef, "files");
  });
  await userEvent.click(screen.getByRole("button", { name: "Add panel surface" }));
  await userEvent.click(page.getByRole("menuitem", { name: /Subagents/ }));
  await expect.element(panel.getByText("Remote review")).toBeVisible();
});

// regression: closing the panel mid-turn refused the first subagent, and finished history opened a closed panel
it("keeps a closed panel closed over finished subagents, and opens for the first that starts", async () => {
  const history = threadWithHistory("subagents-history-parent", 1);
  const finished = familyChild("subagents-history-done", { providerSubagentOf: history.id });
  const parent = threadWithHistory("subagents-first-parent", 1);
  const first = familyChild("subagents-first-worker", { providerSubagentOf: parent.id });
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([history, finished, parent, first]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    proactivePanelsEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${history.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText(`Answer 0 for ${history.id}.`)).toBeVisible();
  await reportSubagent(history, finished, "completed");
  const seenBy = (threadId: ThreadId) =>
    selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      scopeThreadRef(ENVIRONMENT_ID, threadId),
    ).proactiveSubagentsKey;
  await vi.waitFor(() => expect(seenBy(history.id)).toContain(finished.id));
  expect(activeSurfaceOf(history.id)).toBeNull();

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: parent.id },
    }),
  );
  await expect.element(screen.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  await act(() => {
    useRightPanelStore.getState().open(parentRef, "files");
    useRightPanelStore.getState().close(parentRef);
  });
  await reportSubagent(parent, first, "running");
  await expect
    .element(
      screen
        .getByTestId("thread-subagents-panel")
        .getByRole("button", { name: new RegExp(first.title) }),
    )
    .toBeVisible();
});

it("a starting subagent leaves focus in the side chat being typed in", async () => {
  const parent = threadWithHistory("subagents-focus-parent", 1);
  const side = familyChild("subagents-focus-side", { sideChatOf: parent.id });
  const worker = familyChild("subagents-focus-worker", { providerSubagentOf: parent.id });
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, worker]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    proactivePanelsEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await expect.element(screen.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  // Opened mid-turn, so the first subagent arrives after the user's own panel choice.
  await act(() =>
    useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, parent.id), side.id),
  );
  const sideSurface = activeSurfaceOf(parent.id);
  const editor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await userEvent.click(editor);
  await userEvent.keyboard("half a ");

  await reportSubagent(parent, worker, "running");
  const tabs = page.elementLocator(document.querySelector("[data-right-panel-tab-list]")!);
  await expect.element(tabs.getByRole("button", { name: /^Subagents/ })).toBeVisible();
  expect(activeSurfaceOf(parent.id)).toBe(sideSurface);
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("sentence");
  await expect.element(editor).toHaveTextContent("half a sentence");
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sideChatDefaultModelSelection: {
      instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
      model: "gpt-5.5",
    },
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = openSideChatTabs;
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await vi.waitFor(() => expect(sideChatTabs()).toBe(openTabs));
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      modelSelection: expect.objectContaining({
        instanceId: CODEX_PROVIDER.instanceId,
        model: "gpt-5.5",
      }),
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("a side chat that does not start gets its message back unmixed with a moved draft", async () => {
  const thread = threadWithHistory("side-moved-draft", 1);
  const there = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const here = scopeThreadRef(
    EnvironmentId.make("environment-moved-from"),
    ThreadId.make("moving"),
  );
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("/side what is this?");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.fork"),
  );

  const store = useComposerDraftStore.getState();
  store.setPrompt(here, "Half-written message");
  const shell = Atom.make({
    handoff: {
      handoffId: "handoff",
      environmentId: ENVIRONMENT_ID,
      label: "There",
      state: "departed" as const,
      threadId: thread.id,
    },
  });
  using cleanup = new DisposableStack();
  cleanup.defer(
    subscribeMovedComposerDrafts({
      registry: appAtomRegistry,
      threadRefsAtom: Atom.make<ReadonlyArray<ScopedThreadRef>>([here]),
      threadShellAtom: () => shell,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    }),
  );
  await rejectPendingCommand("Side chats are paused.");

  await vi.waitFor(() => expect(readComposerDraftPrompt(there)).toContain("/side"));
  expect(readComposerDraftPrompt(there)).toBe("/side what is this?");
  await expect.element(editor).toHaveTextContent("/side what is this?");
  expect(readComposerDraftPrompt(here)).toBe("Half-written message");

  // The moved draft follows once this composer is free.
  store.clearComposerContent(there);
  await expect.element(editor).toHaveTextContent("Half-written message");
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

async function withSideChatComposer(
  options: {
    readonly providers?: ReadonlyArray<unknown>;
    readonly settings?: Record<string, unknown>;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly defaultModel: { readonly instanceId: string; readonly model: string };
  },
  run: (side: {
    readonly send: (text: string) => Promise<void>;
    readonly messages: () => ReadonlyArray<Record<string, unknown>>;
    readonly lastFork: () => Record<string, unknown>;
    readonly editor: Locator;
    readonly openTabs: () => number;
    readonly threadRef: ScopedThreadRef;
  }) => Promise<void>,
) {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-model", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    ...(options.providers ? { providers: options.providers } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.keybindings ? { keybindings: options.keybindings } : {}),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sideChatDefaultModelSelection: {
      instanceId: ProviderInstanceId.make(options.defaultModel.instanceId),
      model: options.defaultModel.model,
    },
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const sideChatTabs = openSideChatTabs;
  const forks = () => dispatchedCommands().filter((command) => command.type === "thread.fork");
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await run({
    send: async (text) => {
      const openTabs = sideChatTabs();
      await userEvent.click(editor);
      await insertText(text);
      await userEvent.keyboard("{Enter}");
      // The tab opens once the start finished; until then `/side` refuses another side chat.
      await vi.waitFor(() => expect(sideChatTabs()).toBe(openTabs + 1));
    },
    messages,
    lastFork: () => forks().at(-1)!,
    editor,
    openTabs: sideChatTabs,
    threadRef: scopeThreadRef(ENVIRONMENT_ID, thread.id),
  });
}

const PARENT_MODEL = { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.4" };

it("/side takes its model from a model: mention that the @ menu inserts", async () => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" } },
    async (side) => {
      await side.send("/side model:codex/gpt-5.4 verify this");
      expect(side.messages()).toEqual([
        expect.objectContaining({
          text: "verify this",
          modelSelection: expect.objectContaining(PARENT_MODEL),
        }),
      ]);
    },
  );
});

it("/side takes its model from a typed @ name and leaves a file name alone", async () => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" } },
    async (side) => {
      await side.send("/side @gpt-5.4 verify this");
      await side.send("/side @src/nothing.ts verify that");
      expect(side.messages()).toEqual([
        expect.objectContaining({
          text: "verify this",
          modelSelection: expect.objectContaining(PARENT_MODEL),
        }),
        expect.objectContaining({
          text: "@src/nothing.ts verify that",
          modelSelection: expect.objectContaining({
            instanceId: CODEX_PROVIDER.instanceId,
            model: "gpt-5.5",
          }),
        }),
      ]);
    },
  );
});

it.each([
  { mention: "@gpt", notice: '"gpt" matches more than one model.' },
  { mention: "@gpt-9.9", notice: 'No available model matches "gpt-9.9".' },
  { mention: "model:codex/gone", notice: 'No available model matches "model:codex/gone".' },
])("/side $mention keeps the draft and says why no side chat started", async (typed) => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" } },
    async (side) => {
      using _draft = {
        [Symbol.dispose]: () =>
          useComposerDraftStore.getState().clearComposerContent(side.threadRef),
      };
      const text = `/side ${typed.mention} verify this`;
      await userEvent.click(side.editor);
      await insertText(text);
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText(typed.notice, { exact: false })).toBeVisible();
      expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.fork");
      expect(side.openTabs()).toBe(0);
      expect(readComposerDraftPrompt(side.threadRef)).toBe(text);
    },
  );
});

it("/side takes its model from a pick in the @ menu", async () => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" } },
    async (side) => {
      await userEvent.click(side.editor);
      await insertText("/side @gpt-5.4");
      await userEvent.click(page.getByRole("option", { name: /gpt-5\.4/i }).first());
      await insertText("verify this");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(side.openTabs()).toBe(1));
      expect(side.messages()).toEqual([
        expect.objectContaining({
          text: "verify this",
          modelSelection: expect.objectContaining(PARENT_MODEL),
        }),
      ]);
    },
  );
});

it("opens an empty side chat from the command palette and from its shortcut", async () => {
  await withSideChatComposer(
    {
      defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" },
      keybindings: compileResolvedKeybindingsConfig([
        { key: "ctrl+alt+u", command: "thread.sideChat" },
      ]),
    },
    async (side) => {
      await act(() => openCommandPalette({ query: "New side chat" }));
      await userEvent.click(page.getByRole("option", { name: /New side chat/ }).first());
      await vi.waitFor(() => expect(side.openTabs()).toBe(1));

      await userEvent.click(side.editor);
      await userEvent.keyboard("{Control>}{Alt>}u{/Alt}{/Control}");
      await vi.waitFor(() => expect(side.openTabs()).toBe(2));

      // The palette holds focus, so it handles the shortcut itself.
      await act(() => openCommandPalette());
      await expect.element(page.getByRole("combobox").last()).toHaveFocus();
      await userEvent.keyboard("{Control>}{Alt>}u{/Alt}{/Control}");
      await vi.waitFor(() => expect(side.openTabs()).toBe(3));
      expect(side.messages()).toEqual([]);
    },
  );
});

it("/side with only a model opens an empty side chat on that model", async () => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" } },
    async (side) => {
      await side.send("/side model:codex/gpt-5.4");
      expect(side.messages()).toEqual([]);
      const target = scopeThreadRef(ENVIRONMENT_ID, side.lastFork().targetThreadId as ThreadId);
      expect(
        useComposerDraftStore.getState().getComposerDraft(target)?.modelSelectionByProvider,
      ).toEqual({ codex: expect.objectContaining(PARENT_MODEL) });
    },
  );
});

it("/side falls back to the parent's model when the default model's instance is off", async () => {
  await withSideChatComposer(
    {
      providers: [CODEX_PROVIDER, { ...CLAUDE_PROVIDER, enabled: false }],
      settings: {
        providerInstances: {
          [CLAUDE_PROVIDER.instanceId]: { driver: "claudeAgent", enabled: false },
        },
      },
      defaultModel: { instanceId: CLAUDE_PROVIDER.instanceId, model: "claude-opus-4-6" },
    },
    async (side) => {
      await side.send("/side verify this");
      expect(side.messages()).toEqual([
        expect.objectContaining({ modelSelection: expect.objectContaining(PARENT_MODEL) }),
      ]);
    },
  );
});

it("/side falls back to the parent's model when the default model was deleted", async () => {
  await withSideChatComposer(
    { defaultModel: { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-deleted" } },
    async (side) => {
      await side.send("/side verify this");
      expect(side.messages()).toEqual([
        expect.objectContaining({ modelSelection: expect.objectContaining(PARENT_MODEL) }),
      ]);
    },
  );
});

it("opening Settings without a page event closes the composer model picker and permissions menu", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-29219");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-29219"),
    });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  // The desktop menu's open-settings accelerator navigates with no key or pointer event in the page.
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect.element(search).not.toBeInTheDocument();

  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  await page.getByRole("button", { name: /^Permissions: / }).click();
  // The modal Settings dialog aria-hides everything outside it, so match text, not role.
  const permissions = page.getByText("Allow commands and edits without prompts.").last();
  await expect.element(permissions).toBeVisible();
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect.element(permissions).not.toBeInTheDocument();
});

it("a new thread on a branch with changes opens them from thread details", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using _environment = installFakeEnvironment([]);
  using _status = answerRpc(WS_METHODS.subscribeVcsStatus, () =>
    Stream.concat(
      Stream.make({
        _tag: "snapshot" as const,
        local: {
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feature",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          branchChanges: { baseRef: "main", insertions: 150, deletions: 97 },
        },
        remote: null,
      }),
      Stream.never,
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-43905");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-43905"),
      // Its own checkout, so the status subscription is this test's and not an earlier one's.
      worktreePath: "/workspace/render-43905",
    });

  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const changesRow = page.getByRole("button", {
    name: /^Changes\s*vs main\s*150 additions, 97 deletions/,
  });
  // The row already shows the branch's totals, so it has to open them.
  await expect.element(changesRow).toBeEnabled();

  await changesRow.click();
  // The panel reads the draft's checkout; without one it asks for a thread instead.
  await expect.element(page.getByText("Loading changes...")).toBeVisible();
});

it("the alternate steer shortcut sends the first queued message from an empty composer", async () => {
  const history = threadWithHistory("steer-first-queued", 3);
  const [active, first, second] = history.runs;
  const thread = {
    ...history,
    runs: [
      { ...active!, status: "starting" as const, startedAt: null, completedAt: null },
      ...[first!, second!].map((run) => ({
        ...run,
        status: "queued" as const,
        startedAt: null,
        completedAt: null,
      })),
    ],
    items: history.items.filter((item) => item.type === "user_message"),
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Send now" }).first()).toBeEnabled();
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");

  await vi.waitFor(() => {
    expect(
      dispatchedCommands().filter((command) => command.type === "queued-message.promote-to-steer"),
    ).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        queuedRunId: first!.id,
        targetRunId: active!.id,
      }),
    ]);
  });
});

it("keeps another agent selected for a queued message edited while a turn starts", async () => {
  const name = "queued-edit-agent";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "starting" as const, startedAt: null, completedAt: null },
      {
        ...history.runs[1]!,
        status: "queued" as const,
        startedAt: null,
        completedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
          model: "claude-opus-4-6",
        },
      },
    ],
    items: history.items.filter((item) => item.type === "user_message"),
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Edit queued message" }).click();
  const composer = page.elementLocator(
    page.getByTestId("composer-editor").element().closest("form")!,
  );
  await expect.element(composer.getByRole("button", { name: /Claude|Opus/ })).toBeVisible();
});

it("keeps an edited queued message open when moving it to the stash fails", async () => {
  const name = "stash-queued-edit-refused";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "running" as const, completedAt: null },
      { ...history.runs[1]!, status: "queued" as const, startedAt: null, completedAt: null },
    ],
    items: history.items.filter((item) => item.id !== `${name}-assistant-1`),
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "queued-run.cancel",
  });
  using _stash = {
    [Symbol.dispose]: () => {
      for (const entry of usePromptStashStore.getState().entries) {
        usePromptStashStore.getState().takeEntry(entry.id);
      }
    },
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await page.getByRole("button", { name: "Edit queued message" }).click();
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("Send this version instead");
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().some((command) => command.type === "queued-run.cancel")).toBe(true),
  );
  await act(() => rejectPendingCommand("The queued message could not be canceled."));

  expect(page.getByRole("button", { name: /^Stashed prompts/ }).elements().length).toBe(0);
  expect(editor.element().textContent).toContain("Send this version instead");
  await expect
    .element(page.getByText("Could not move the queued message to the stash"))
    .toBeInTheDocument();
});

it("choice-only pending question keeps keyboard focus in the composer", async () => {
  const thread = threadWithHistory("thread-choice-question-focus", 1);
  const asking = threadWithQuestion("thread-choice-question-focus", "Pick an option?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await expect.element(editor).toHaveFocus();

  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Pick an option?")).toBeVisible();
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      screen.container.querySelector('[data-pending-user-input-toggle="expanded"]'),
    ),
  );
});

// regression: issue #1053 undo after an answered question replaced the unsent draft
it("undo during and after a question leaves the unsent draft and its file alone", async () => {
  const thread = threadWithHistory("thread-question-undo", 1);
  const asking = threadWithQuestion("thread-question-undo", "Which name?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || question?.type !== "user_input_request") throw new Error("no question");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const draft = () => useComposerDraftStore.getState().getComposerDraft(threadRef);
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(threadRef),
  };
  const undo = isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";
  const editor = page.getByTestId("composer-editor");
  const file = new File(["notes"], "notes.txt", { type: "text/plain" });
  await act(async () => {
    useComposerDraftStore
      .getState()
      .addFiles(
        threadRef,
        [{ type: "file", id: "f", name: file.name, mimeType: file.type, sizeBytes: 5, file }],
        { appendReference: true },
      );
  });
  const chip = draft()?.prompt ?? "";
  expect(chip).toContain("notes.txt");
  await userEvent.click(editor);
  await userEvent.keyboard("{End}Keep this");
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", " draft");
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true, bubbles: true }),
      );
  });
  await vi.waitFor(() => expect(draft()?.prompt).toBe(`${chip}Keep this draft`));

  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: {
      ...question,
      questions: question.questions.map((entry) => ({ ...entry, allowCustomAnswer: true })),
    },
  });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which name?")).toBeVisible();
  await expect.element(editor).toHaveTextContent("");
  await userEvent.click(editor);
  await userEvent.keyboard(undo);
  await expect.element(editor).toHaveTextContent("");
  await userEvent.keyboard("An answer");
  await expect.element(editor).toHaveTextContent("An answer");
  // Text left in an unsent answer would join the draft when the question closes.
  await userEvent.keyboard("{Backspace>9/}");
  await expect.element(editor).toHaveTextContent("");

  await emitThreadEvent(thread.id, {
    type: "runtime-request.updated",
    payload: { ...request, status: "resolved", resolvedAt: request.createdAt },
  });
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Keep this draft"));
  await userEvent.click(editor);
  await userEvent.keyboard(undo);
  await vi.waitFor(() => expect(draft()?.prompt).toBe(`${chip}Keep this`));
  expect(draft()?.files.map((entry) => entry.file)).toEqual([file]);
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  } else {
    // Commands of one thread go out one at a time, so the message waits behind this one.
    void runAtomCommand(appAtomRegistry, threadEnvironment.visit, {
      environmentId: ENVIRONMENT_ID,
      input: { threadId: thread.id, visitedAt: "2026-01-01T00:00:00.000Z" },
    });
    await vi.waitFor(() =>
      expect(dispatchedCommands().map((sent) => sent.type)).toContain("thread.visit"),
    );
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  const hint = page.getByRole("button", { name: "Use suggested prompt" });
  // A screen reader can focus the hint from browse mode; a letter typed there starts the draft.
  hint.element().focus();
  await userEvent.keyboard("h");
  await vi.waitFor(() => expect(editor.element().textContent).toBe("h"));
  await userEvent.keyboard("{Backspace}");
  await hint.click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  }, 5_000);
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("names the thread a delegated one came from by its current title, which the shell leaves out", async () => {
  const parentThreadId = ThreadId.make("settled-parent");
  const delegated = {
    ...threadWithHistory("thread-delegated-renamed", 1),
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: parentThreadId,
      title: "Title when delegated",
    },
  };
  using _environment = installFakeEnvironment([delegated]);
  using _titles = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, () =>
    Effect.succeed({ [parentThreadId]: "Renamed since" }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(page.getByRole("button", { name: "Open parent thread: Renamed since" }).first())
    .toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

it("text pasted while the composer is unfocused starts below a divider at its end", async () => {
  const thread = threadWithHistory("paste-below-divider", 1);
  using _environment = installFakeEnvironment([thread]);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore.getState().setPrompt(threadRef, "above\n---");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("above");
  (editor.element() as HTMLElement).blur();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "below");
  document.body.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await expect.element(editor).toHaveTextContent("abovebelow");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "above\n---\nbelow",
  );
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = {
    ...history,
    runs: [run],
    pullRequests: [
      {
        host: "github.com",
        repository: "example/repo",
        number: 1,
        url: "https://github.com/example/repo/pull/1",
        source: "manual" as const,
        linkedAt: "2026-01-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
        watch: {
          startedAt: "2026-01-01T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-01-01T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      },
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByText(/Watching pull request #1/)).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: upstream issue `65493`
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  const search = page.getByPlaceholder("Search models...");
  const beforeFocus = document.activeElement;
  await userEvent.hover(trigger);
  await expect.element(search).toBeInTheDocument();
  await expect.element(search).not.toBeVisible();
  expect(isModelPickerOpen()).toBe(false);
  expect(document.activeElement).toBe(beforeFocus);
  const preparedInput = search.element();
  await commands.pointerDown();
  try {
    await expect.element(search).toBeVisible();
    expect(search.element()).toBe(preparedInput);
    // In a short window the menu can open under the mouse before release.
    await page.getByRole("option").first().hover({ force: true });
  } finally {
    await commands.pointerUp();
  }
  await expect.element(search).toHaveFocus();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

it("a folder dropped with the caret inside the prompt keeps its path", async () => {
  const thread = threadWithHistory("folder-drop", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("fix this bug{ArrowLeft}{ArrowLeft}{ArrowLeft}");

  const dropTarget = document.querySelector("[data-chat-workspace-drop-target]");
  const folder = new File([], "reports");
  // A real DataTransfer cannot hold a directory entry, so the drop carries a stand-in.
  const folderDrag = (type: string) => {
    const event = new DragEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        types: ["Files"],
        files: [folder],
        items: [
          {
            kind: "file",
            getAsFile: () => folder,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
        ],
        dropEffect: "none",
      },
    });
    return event;
  };
  {
    // Only what a drop reads; a fuller bridge would switch the whole app into desktop mode.
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dropTarget?.dispatchEvent(folderDrag("dragenter"));
    });
    await act(() => {
      dropTarget?.dispatchEvent(folderDrag("drop"));
    });
  }

  await expect.element(page.getByRole("button", { name: "Preview /tmp/reports" })).toBeVisible();
  expect(editor.element().textContent).toContain("fix this");
});

async function renderRunningThread(name: string) {
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  return {
    editor: page.getByTestId("composer-editor"),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("/clear after an unresolved context reference shows plain send during a running turn", async () => {
  await using view = await renderRunningThread("clear-dangling-reference");
  await userEvent.click(view.editor);
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "[Reply](t3-context://v1/response/response_gone) ");
  view.editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await insertText("/clear ");

  // Enter strips the reference and runs `/clear` locally, so it must not offer to steer.
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Your next message starts a fresh session")).toBeVisible();
});

it("/clear with a still-compressing image offers to steer or queue during a running turn", async () => {
  await using view = await renderRunningThread("clear-compressing-image");
  const compressed = Promise.withResolvers<void>();
  compression.gate = compressed.promise;
  using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
  using _uploads = acceptAttachmentUploads();
  await userEvent.click(view.editor);
  await insertText("/clear ");
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  view.editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));

  // Enter waits for the image and sends `/clear` with it to the agent, not as a local command.
  await expect.element(page.getByRole("button", { name: /^(Steer|Queue) message$/ })).toBeVisible();
  compressed.resolve();
});

it("highlights the top match when a second @ mention search resolves after kept results", async () => {
  const draftId = DraftId.make("draft-mention-second-query");
  using _environment = installFakeEnvironment([]);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-mention-second-query"),
      // Its own checkout, so searchEntries does not reuse cached results from an earlier run.
      worktreePath: "/workspace/mention-second-query",
    });
  let releaseSecondSearch = () => {};
  const secondSearchGate = new Promise<void>((resolve) => {
    releaseSecondSearch = resolve;
  });
  const requestedQueries: string[] = [];
  using _searchEntries = answerRpc(
    WS_METHODS.projectsSearchEntries,
    ({ query }: { query: string }) => {
      requestedQueries.push(query);
      if (query === "caf") {
        return Effect.promise(() => secondSearchGate).pipe(
          Effect.as({
            entries: [
              { path: "docs/café-résumé.txt", kind: "file" as const },
              { path: "docs/my notes file.md", kind: "file" as const },
            ],
            truncated: false,
          }),
        );
      }
      return Effect.succeed({
        entries: [
          { path: "docs/my notes file.md", kind: "file" as const },
          { path: "lib/index.ts", kind: "file" as const },
        ],
        truncated: false,
      });
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("@notes");
  await expect
    .element(page.getByRole("option", { name: /my notes file\.md/ }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveTextContent("my notes file.md");

  await insertText("@caf");
  await vi.waitFor(() => expect(requestedQueries).toContain("caf"));
  await expect.element(page.getByRole("option", { name: /my notes file\.md/ })).toBeVisible();
  releaseSecondSearch();

  await expect
    .element(page.getByRole("option", { name: /café-résumé\.txt/ }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveTextContent("my notes file.md café-résumé.txt");
});

async function renderIdleThread(name: string, prompt: string) {
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread]);
  useComposerDraftStore
    .getState()
    .setPrompt(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(thread.id)), prompt);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  return {
    editor: page.getByTestId("composer-editor"),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("offers Cite after a touch long press and follows selection handle changes", async () => {
  await page.viewport(1100, 780);
  await using _app = await renderIdleThread("touch-selection", "");
  const answer = page.getByText("Answer 0 for touch-selection.");
  await expect.element(answer).toBeVisible();
  const reply = answer.element();
  const selection = window.getSelection()!;
  const touch = { pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true };
  reply.dispatchEvent(new PointerEvent("pointerdown", touch));
  selection.setBaseAndExtent(reply.firstChild!, 0, reply.firstChild!, 6);
  const menu = new PointerEvent("contextmenu", touch);
  reply.dispatchEvent(menu);
  reply.dispatchEvent(new PointerEvent("pointercancel", touch));
  // Android Chrome shows its Copy bar only when the page leaves this event alone.
  expect(menu.defaultPrevented).toBe(false);
  const cite = page.getByRole("button", { name: "Cite selection in composer" });
  await expect.element(cite).toBeVisible();

  // Chromium moves the selection handles without delivering mouseup.
  const changed = new Promise<void>((resolve) => {
    document.addEventListener("selectionchange", () => resolve(), { once: true });
  });
  selection.extend(reply.firstChild!, 12);
  await changed;
  // Android Chrome sends another contextmenu when the handle is let go.
  reply.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true }));
  await expect.element(cite).toBeVisible();
  await userEvent.click(cite);
  await expect.element(page.getByLabelText("Comment on selected text")).toHaveFocus();
  await expect.element(page.getByText("Answer 0 for", { exact: true })).toBeVisible();
});

it.each([
  { caret: "in an empty prompt", prompt: "", back: 0, expected: "Continue!" },
  { caret: "at the end", prompt: "fix this bug", back: 0, expected: "fix this bug Continue!" },
  { caret: "mid-text", prompt: "fix this bug", back: 3, expected: "fix this bug Continue!" },
])(
  "Continue on a stopped reply adds the word with the caret $caret",
  async ({ caret, prompt, back, expected }) => {
    using _stop = answerRpc(WS_METHODS.serverGetThreadInferenceStop, () =>
      Effect.succeed({
        stop: { reason: "loop", model: "model-a", serverId: "gpu", at: "2099-01-01T00:00:00.000Z" },
      }),
    );
    await using view = await renderIdleThread(`continue-${caret.replaceAll(" ", "-")}`, prompt);
    await userEvent.click(view.editor);
    await userEvent.keyboard(`{End}${"{ArrowLeft}".repeat(back)}`);

    await userEvent.click(page.getByRole("button", { name: "Continue", exact: true }));
    await expect.element(view.editor).toHaveFocus();
    await userEvent.keyboard("!");

    await vi.waitFor(() => expect(view.editor.element().textContent).toBe(expected));
  },
);

it.each([
  { place: "inline code", prompt: "`see @notes`", taken: false },
  { place: "plain text", prompt: "see @notes", taken: true },
])("Escape beside an @ word in $place is taken by the menu: $taken", async ({ prompt, taken }) => {
  await using view = await renderIdleThread(`escape-${taken}`, prompt);
  await userEvent.click(view.editor);
  await userEvent.keyboard("{End}{ArrowLeft}{ArrowLeft}");
  // The menu stops the keys it takes; the rest reach the app's own Escape shortcuts.
  let reachedApp = false;
  const record = (event: KeyboardEvent) => {
    if (event.key === "Escape") reachedApp = true;
  };
  document.body.addEventListener("keydown", record);
  using _record = {
    [Symbol.dispose]: () => document.body.removeEventListener("keydown", record),
  };

  await userEvent.keyboard("{Escape}");

  expect(reachedApp).toBe(!taken);
});

it("archiving a side chat from its header does not add it to Reopen Closed Tab history", async () => {
  await page.viewport(1400, 900);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = threadWithHistory("side-archive-reopen", 1);
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  resetConfirmDialogForTests();
  using _confirmDialog = { [Symbol.dispose]: resetConfirmDialogForTests };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  useClosedViewStore.setState({ entries: [] });
  using _closedViews = { [Symbol.dispose]: () => useClosedViewStore.setState({ entries: [] }) };
  useClosedViewStore.getState().remember({
    kind: "panel-tab",
    threadRef: parentRef,
    surface: { kind: "diff", id: "diff" },
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("/side check this");
  await userEvent.keyboard("{Enter}");

  const archiveButton = screen.getByRole("button", { name: "Archive side chat", exact: true });
  await expect.element(archiveButton).toBeEnabled();
  await userEvent.click(archiveButton);

  await expect.element(screen.getByTestId("side-thread-pane")).not.toBeInTheDocument();
  expect(
    useClosedViewStore
      .getState()
      .entries.map((entry) => (entry.kind === "panel-tab" ? entry.surface.id : entry.kind)),
  ).toEqual(["diff"]);
});

it("keeps an unused side chat with an unsent draft when closing its tab", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-draft", 1);
  const sideChat = { ...threadWithHistory("side-draft", 0), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  const pane = page.getByTestId("side-thread-pane");
  await userEvent.click(pane.getByTestId("composer-editor"));
  await insertText("unfinished notes");
  await vi.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe("unfinished notes"));
  await userEvent.click(page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }));
  await expect.element(pane).not.toBeInTheDocument();
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}t{/Shift}{/ControlOrMeta}");
  await expect.element(pane.getByTestId("composer-editor")).toHaveTextContent("unfinished notes");

  await userEvent.click(pane.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe(""));
  await userEvent.click(page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.delete"),
  );
});
