import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  dispatchedTurns: [] as Array<Record<string, unknown>>,
  nextTurnResult: null as (() => AtomCommandResult<unknown, unknown>) | null,
  onStartTurn: null as ((input: Record<string, unknown>) => void) | null,
  nextAdvanceAction: null as (() => void) | null,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => async (value: { readonly input: Record<string, unknown> }) => {
    harness.dispatchedTurns.push(value.input);
    harness.onStartTurn?.(value.input);
    return harness.nextTurnResult ? harness.nextTurnResult() : AsyncResult.success(undefined);
  }) as never,
}));

vi.mock(import("../../advanceToNextThread"), async (importOriginal) => ({
  ...(await importOriginal()),
  planAdvanceToNextThread: () => harness.nextAdvanceAction,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => AsyncResult.success(undefined)) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: () => true,
}));

vi.mock(import("../../state/peerLinks"), async (importOriginal) => ({
  ...(await importOriginal()),
  useLinkedEnvironments: () => new Map(),
}));

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => async () => null,
}));

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => async () => undefined,
}));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useClientSettingsHydrated: () => true,
}));

import { useComposerSend } from "./useComposerSend";

const environmentId = EnvironmentId.make("env:reply-send");
const projectId = ProjectId.make("project:reply-send");
const threadId = ThreadId.make("thread:reply-send");
const routeThreadKey = `${environmentId}:${threadId}`;
const runId = RunId.make("run:reply-send:1");
const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function resetHarness() {
  harness.dispatchedTurns.length = 0;
  harness.nextTurnResult = null;
  harness.onStartTurn = null;
  harness.nextAdvanceAction = null;
}

function ReplySendHarness(props: {
  readonly routeThreadKey?: string;
  readonly activeEnvironmentUnavailable?: boolean;
  readonly resumeCompactionTokens?: number | null;
  readonly persistSettings?: () => Promise<AtomCommandResult<void, unknown>>;
  readonly setThreadError?: (threadId: ThreadId, error: string | null) => void;
  readonly onResult: (result: unknown) => void;
}) {
  const activeRouteKey = props.routeThreadKey ?? routeThreadKey;
  const composerRef: ComposerHandleRef = {
    current: {
      getSendContext: () => ({
        providerAvailable: true,
        selectedModelSelection: claudeModelSelection,
        selectedProvider: "claudeAgent",
        selectedModel: "claude-sonnet-4-6",
        selectedProviderModels: [],
        selectedPromptEffort: null,
        multipleModelSelections: null,
        prompt: "Unsent draft text",
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        shownPendingApprovalIds: [],
        answeringPendingUserInput: false,
      }),
      validateProviderInput: () => true,
      getAttachmentTargetKey: () => composerTargetKey({ environmentId, threadId }),
      hasPendingAttachments: () => false,
      resetCursorState: () => undefined,
    } as never,
  };

  const { onSend, sendReplySuggestion } = useComposerSend({
    environmentId,
    routeThreadKey: activeRouteKey,
    currentRouteThreadKeyRef: { current: activeRouteKey },
    draftId: null,
    draftThread: null,
    activeThread: {
      id: threadId,
      environmentId,
      projectId,
      worktreePath: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      latestRun: {
        runId,
        status: "completed",
        startedAt: "2026-04-20T00:00:00.000Z",
      },
    } as never,
    activeThreadKey: routeThreadKey,
    activeThreadBranch: null,
    activeProject: {
      id: projectId,
      environmentId,
      title: "Repo",
      workspaceRoot: "/tmp/repo",
    } as never,
    activeProjectIsScratch: false,
    activeProjectDefaultModelSelection: claudeModelSelection,
    activeMessageCount: 2,
    isServerThread: true,
    isLocalDraftThread: false,
    isGitRepo: true,
    knownIsGitRepo: true,
    phase: "ready",
    runtimeMode: "full-access",
    sendEnvMode: "local",
    worktreeRepositories: undefined,
    startFromOrigin: false,
    localCheckoutBranchMismatch: null,
    logicalProjectEnvironments: [] as never,
    providerInstanceEntries: [] as never,
    composerRef,
    composerDraftTarget: { environmentId, threadId },
    promptRef: { current: "Unsent draft text" },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    queuedRunEdit: { isEditing: false } as never,
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: props.activeEnvironmentUnavailable ?? false,
    isSendBusy: false,
    sendQueuesBehindSetup: false,
    isDraftHeroState: false,
    panelAnimationsActive: false,
    panelAnimationDurationMs: 0,
    keepFullHistory: false,
    freshSessionAvailable: false,
    onForkLatest: undefined,
    resumeCompactionTokens: props.resumeCompactionTokens ?? null,
    usageLimitsKey: null,
    usageLimitsOffered: false,
    openUsageLimits: () => false,
    clearUsageLimitsFor: () => undefined,
    needsLoadBalancing: false,
    loadBalancing: { pending: false } as never,
    refreshBeforeSend: () => null,
    readPendingEnvironmentChange: () => null,
    pendingApprovals: [],
    respondingRequestIds: [],
    activePendingUserInput: null,
    onAdvanceActivePendingUserInput: () => undefined,
    onRespondToApproval: async () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: () => undefined,
    beginWorktreeSetup: () => () => undefined,
    captureDraftHeroComposerRect: () => undefined,
    setDockedDraftHeroThreadKey: () => undefined,
    setSetupQueueSendThreadKey: () => undefined,
    setOptimisticUserMessages: () => undefined,
    optimisticBlobPreviews: { track: () => undefined, release: () => undefined },
    setThreadError: (props.setThreadError ?? (() => undefined)) as never,
    setKeepFullHistory: () => undefined,
    anchorNewTurn: () => undefined,
    acknowledgeActiveThreadWoke: () => undefined,
    onSideChat: undefined,
    sideChatDisabledReason: null,
    handleNewThreadInActiveProject: () => undefined,
    persistThreadSettingsForNextTurn:
      props.persistSettings ?? (async () => AsyncResult.success(undefined)),
    linkCheckoutPullRequest: () => undefined,
  });

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          void sendReplySuggestion("OK", runId).then(props.onResult);
        }}
      >
        Send suggested reply
      </button>
      <button
        type="button"
        onClick={() => {
          void onSend(undefined, "auto", "next").then(props.onResult);
        }}
      >
        Send and next
      </button>
    </div>
  );
}

it("runs shared idle compaction prep, sends replySuggestion fail-fast, and keeps composer draft untouched", async () => {
  resetHarness();
  const draftTarget = { environmentId, threadId };
  useComposerDraftStore.getState().setPrompt(draftTarget, "Unsent work-in-progress draft");
  useComposerDraftStore.getState().addImages(draftTarget, [
    {
      type: "image",
      id: "draft-img-1",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 128,
      previewUrl: "blob:diagram",
      file: new File(["png"], "diagram.png", { type: "image/png" }),
    },
  ]);

  const completed = deferred<unknown>();
  try {
    await using screen = await render(
      <ReplySendHarness resumeCompactionTokens={45_000} onResult={completed.resolve} />,
    );

    await screen.getByRole("button", { name: "Send suggested reply" }).click();
    await completed.promise;

    // 1. Shared idle compaction ran first, then the reply queued behind it with replySuggestion metadata.
    expect(harness.dispatchedTurns).toHaveLength(2);
    expect(harness.dispatchedTurns[0]).toMatchObject({
      threadId,
      message: { text: "/compact", attachments: [], idleCompaction: "onReturn" },
      waitForSession: false,
      resendAfterSocketLoss: false,
    });
    expect(harness.dispatchedTurns[1]).toMatchObject({
      threadId,
      message: { text: "OK", attachments: [] },
      dispatchMode: "queue",
      replySuggestion: { sourceRunId: runId, reply: "OK" },
      waitForSession: false,
      resendAfterSocketLoss: false,
    });

    // 2. Composer draft text and attachments stayed completely intact and unmixed.
    const draft =
      useComposerDraftStore.getState().draftsByThreadKey[composerTargetKey(draftTarget)];
    expect(draft?.prompt).toBe("Unsent work-in-progress draft");
    expect(draft?.images).toHaveLength(1);
    expect(draft?.images[0]?.id).toBe("draft-img-1");
  } finally {
    useComposerDraftStore.getState().clearDraftThread(draftTarget);
  }
});

it("discards unsent suggested reply if connection drops during settings persistence", async () => {
  resetHarness();
  const settingsPending = deferred<AtomCommandResult<void, unknown>>();
  const completed = deferred<unknown>();

  await using screen = await render(
    <ReplySendHarness
      activeEnvironmentUnavailable={false}
      persistSettings={() => settingsPending.promise}
      onResult={completed.resolve}
    />,
  );

  await screen.getByRole("button", { name: "Send suggested reply" }).click();
  await screen.rerender(
    <ReplySendHarness
      activeEnvironmentUnavailable={true}
      persistSettings={() => settingsPending.promise}
      onResult={completed.resolve}
    />,
  );
  settingsPending.resolve(AsyncResult.success(undefined));
  await completed.promise;

  expect(harness.dispatchedTurns).toHaveLength(0);
});

it("discards unsent suggested reply if connection drops and reconnects during settings persistence, keeping draft intact", async () => {
  resetHarness();
  const draftTarget = { environmentId, threadId };
  useComposerDraftStore.getState().setPrompt(draftTarget, "Keep this draft");
  const settingsPending = deferred<AtomCommandResult<void, unknown>>();
  const completed = deferred<unknown>();

  try {
    await using screen = await render(
      <ReplySendHarness
        activeEnvironmentUnavailable={false}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );

    await screen.getByRole("button", { name: "Send suggested reply" }).click();
    // Disconnect and reconnect before persistThreadSettingsForNextTurn resolves.
    await screen.rerender(
      <ReplySendHarness
        activeEnvironmentUnavailable={true}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );
    await screen.rerender(
      <ReplySendHarness
        activeEnvironmentUnavailable={false}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );
    settingsPending.resolve(AsyncResult.success(undefined));
    await completed.promise;

    expect(harness.dispatchedTurns).toHaveLength(0);
    const draft =
      useComposerDraftStore.getState().draftsByThreadKey[composerTargetKey(draftTarget)];
    expect(draft?.prompt).toBe("Keep this draft");
  } finally {
    useComposerDraftStore.getState().clearDraftThread(draftTarget);
  }
});

it("discards unsent suggested reply if thread switches A -> B -> A during settings persistence, keeping draft intact", async () => {
  resetHarness();
  const draftTarget = { environmentId, threadId };
  useComposerDraftStore.getState().setPrompt(draftTarget, "Keep draft across route switch");
  const settingsPending = deferred<AtomCommandResult<void, unknown>>();
  const completed = deferred<unknown>();

  try {
    await using screen = await render(
      <ReplySendHarness
        routeThreadKey={routeThreadKey}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );

    await screen.getByRole("button", { name: "Send suggested reply" }).click();
    // Switch A -> B -> A before persistThreadSettingsForNextTurn resolves.
    await screen.rerender(
      <ReplySendHarness
        routeThreadKey={`${environmentId}:thread:other`}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );
    await screen.rerender(
      <ReplySendHarness
        routeThreadKey={routeThreadKey}
        persistSettings={() => settingsPending.promise}
        onResult={completed.resolve}
      />,
    );
    settingsPending.resolve(AsyncResult.success(undefined));
    await completed.promise;

    expect(harness.dispatchedTurns).toHaveLength(0);
    const draft =
      useComposerDraftStore.getState().draftsByThreadKey[composerTargetKey(draftTarget)];
    expect(draft?.prompt).toBe("Keep draft across route switch");
  } finally {
    useComposerDraftStore.getState().clearDraftThread(draftTarget);
  }
});

it("surfaces the server rejection reason when a suggested reply is rejected", async () => {
  resetHarness();
  harness.nextTurnResult = () =>
    AsyncResult.fail(new Error("This suggested reply is no longer available.")) as never;
  const errors: Array<string | null> = [];
  const completed = deferred<unknown>();

  await using screen = await render(
    <ReplySendHarness
      setThreadError={(_threadId, message) => {
        errors.push(message);
      }}
      onResult={completed.resolve}
    />,
  );

  await screen.getByRole("button", { name: "Send suggested reply" }).click();
  const result = await completed.promise;

  expect(result).toEqual({
    ok: false,
    reason: "This suggested reply is no longer available.",
  });
  expect(errors.at(-1)).toBe("This suggested reply is no longer available.");
});

it("snapshots the send-and-next target after settings persistence and before the first turn dispatch", async () => {
  resetHarness();
  const visitPreSave = vi.fn();
  const visitPostSave = vi.fn();
  const visitAfterFirstTurn = vi.fn();
  harness.nextAdvanceAction = visitPreSave;
  harness.onStartTurn = () => {
    harness.nextAdvanceAction = visitAfterFirstTurn;
  };
  const settingsPending = deferred<AtomCommandResult<void, unknown>>();
  const completed = deferred<unknown>();

  await using screen = await render(
    <ReplySendHarness
      resumeCompactionTokens={45_000}
      persistSettings={() => settingsPending.promise}
      onResult={completed.resolve}
    />,
  );

  await screen.getByRole("button", { name: "Send and next" }).click();
  // Sidebar order changes while settings persistence is still in flight.
  harness.nextAdvanceAction = visitPostSave;
  settingsPending.resolve(AsyncResult.success(undefined));
  await completed.promise;

  expect(visitPostSave).toHaveBeenCalledTimes(1);
  expect(visitPreSave).not.toHaveBeenCalled();
  expect(visitAfterFirstTurn).not.toHaveBeenCalled();
});
