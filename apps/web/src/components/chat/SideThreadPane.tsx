import { useAtomValue } from "@effect/atom-react";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import { serverEnvironment } from "../../state/server";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  normalizeSubagentStatus,
  reconcileProjectedSubagentWithShell,
} from "@t3tools/client-runtime/state/thread-subagents";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  isSideChatBusyRefusal,
  OrchestrationV2DispatchCommandError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { ArchiveIcon, ArrowLeftIcon, ArrowUpRightIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useClosedViewStore } from "../../closedViewStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { releaseComposerDraftUploads } from "../../lib/composerDraftUploads";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { readLocalApi } from "../../localApi";
import {
  hostRightPanel,
  rightPanelHostRef,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { useOpenThreadFamily, useThreadLoadFailure } from "../ThreadRouteView";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { textDirection } from "../../textDirection";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { BackgroundThreadContext } from "./backgroundThread";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { closeThreadFindIn } from "./threadFindStore";
import {
  projectionToTimingSource,
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
} from "./threadSubagentsPanel.logic";

const isDispatchRefusal = Schema.is(OrchestrationV2DispatchCommandError);

export function SubagentPaneHeader(props: {
  readonly title: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2">
      {props.onBackToSubagents ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt("Back to subagents")}
              onClick={props.onBackToSubagents}
            >
              <ArrowLeftIcon />
            </Button>
          }
          label={gt("Back to subagents")}
          side="bottom"
        />
      ) : null}
      {props.leading}
      <h2
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        dir={textDirection(props.title)}
      >
        {props.title}
      </h2>
      {props.trailing}
      {props.onOpenInMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt("Open in main view")}
              onClick={props.onOpenInMainView}
            >
              <ArrowUpRightIcon />
            </Button>
          }
          label={gt("Open in main view")}
          side="bottom"
        />
      ) : null}
      {props.onClose ? (
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt("Close")}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Leaves focus in the pane when its chat goes away under the user. Focus dropped to the page would
 * move to the main composer, along with the rest of the sentence.
 */
function keepFocusInPane(chat: HTMLDivElement) {
  const pane = chat.closest<HTMLElement>("[data-side-chat-pane]");
  return () => {
    if (!chat.contains(chat.ownerDocument.activeElement)) return;
    // After the commit, when the pane can take focus. A closed pane is detached and takes none.
    queueMicrotask(() => pane?.focus({ preventScroll: true }));
  };
}

/**
 * A side chat or a subagent as a tab: the thread's own chat, which decides its bottom, the
 * composer or the read-only bar, as it does on the main screen.
 */
export default function SideThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly parentRef: ScopedThreadRef;
  readonly surface: ThreadSurface;
  readonly parentPanel: SideChatParentPanel;
  readonly onClose: () => void;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
}) {
  const { parentRef, surface } = props;
  const { threadId } = surface;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(parentRef.environmentId, threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the parent panel as host in the panel store, and closes this side chat's find with its pane
  useEffect(() => {
    // A popped-out thread is not shown here, so its panel actions stay its own.
    if (poppedOut) return;
    const ref = scopeThreadRef(parentRef.environmentId, threadId);
    const unhost = hostRightPanel(ref, parentRef);
    return () => {
      unhost();
      // Crossing the sheet breakpoint remounts the pane in the same commit, which re-hosts it.
      queueMicrotask(() => {
        if (rightPanelHostRef(ref) === ref) closeThreadFindIn(scopedThreadKey(ref));
      });
    };
  }, [parentRef, poppedOut, threadId]);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(parentRef.environmentId),
  );
  // The shell can leave an idle subagent out, so its own detail says whether it still exists.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? parentRef.environmentId : null,
    shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(parentRef.environmentId));
  const thread = shell ?? projection?.thread ?? null;
  // `EnvironmentThreadShell` omits `creationSource`; read the underlying wire shell or projection thread.
  const threadMeta = shell?.source ?? projection?.thread ?? null;
  const ownerParentId = thread?.lineage.parentThreadId ?? null;
  const ownerParentRef =
    ownerParentId !== null && ownerParentId !== threadId
      ? scopeThreadRef(parentRef.environmentId, ownerParentId)
      : parentRef;
  const ownerParentProjection = useQuietThreadProjection(ownerParentRef)?.projection;
  // A tab opens for side chats and subagents only, so an unloaded one is still one of them.
  const liveKind = sideThreadKindOf(threadMeta);
  // A deleted thread takes its data with it, so the tab remembers what it showed.
  const [shownKind, setShownKind] = useState(liveKind);
  if (liveKind !== null && liveKind !== shownKind) setShownKind(liveKind);
  const kind = liveKind ?? shownKind ?? "subagent";
  const isSideChat = kind === "side-chat";
  // A focused pane stays focusable when its chat comes back, or focus would drop to the page then.
  const [paneFocused, setPaneFocused] = useState(false);
  const canOperate = useEnvironmentScope(parentRef.environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(parentRef.environmentId),
  );
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const { archiveThread } = useThreadActions();
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const [archiving, setArchiving] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const supportsPromotion =
    useAtomValue(serverEnvironment.configValueAtom(parentRef.environmentId))?.environment
      .capabilities.promoteSideChat === true;
  const promoteSideChat = useAtomCommand(threadEnvironment.promoteSideChat, {
    reportFailure: false,
  });
  const openInMainView = useOpenSurfaceInMainView(parentRef);
  // The first message hands over the parent's context before promotion can happen.
  const canPromote =
    canOperate &&
    supportsPromotion &&
    isSideChat &&
    shell !== null &&
    shell.latestUserMessageAt !== null &&
    shell.runtime?.activeRunId == null &&
    shell.runtime?.status !== "waiting" &&
    shell.runtime?.status !== "queued" &&
    // The shell shows one run's status, which a held or later queue can sit behind.
    projection !== undefined &&
    !projection.runs.some((run) => run.status === "queued") &&
    !archiving &&
    !promoting;
  const promote = async () => {
    if (!canPromote) return;
    setPromoting(true);
    const result = await promoteSideChat({
      environmentId: parentRef.environmentId,
      input: { threadId },
    });
    setPromoting(false);
    if (result._tag === "Success") {
      openInMainView(surface);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not promote the side chat"),
        // Server refusals are English, so the one that clears by waiting gets the client's words.
        ...(isDispatchRefusal(error) && isSideChatBusyRefusal(error.message)
          ? { description: gt("Wait for the side chat's turn to finish, then try again.") }
          : error instanceof Error
            ? { description: error.message }
            : {}),
      });
    }
  };
  // Closing an unused side chat deletes it, which would leave the link unreadable.
  const canAddToChat = shell !== null && shell.latestUserMessageAt !== null;
  const addToChat = () => {
    if (!canAddToChat) return;
    useComposerDraftStore
      .getState()
      .addThreadContexts(parentRef, [threadContextRecord(threadRef, shell.title)], {
        insertAtCaret: false,
      });
  };

  const archiveSideChat = async () => {
    if (!canOperate || shell === null || archiving || promoting) return;
    if (confirmThreadArchive) {
      const api = readLocalApi();
      if (!api) return;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(gt('Archive thread "{title}"?', { title: shell.title })),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setArchiving(true);
    const result = await archiveThread(threadRef);
    setArchiving(false);
    if (result._tag === "Success") {
      releaseComposerDraftUploads(threadRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
      useRightPanelStore.getState().closeSurface(parentRef, surface.id);
      useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: parentRef, surface });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to archive thread"),
        description: thrownErrorMessage(error, m),
      });
    }
  };

  const matchedSubagent = isSideChat
    ? undefined
    : selectLatestSubagentsByChildThread(ownerParentProjection?.subagents ?? []).get(threadId);
  const timingSource = shell?.source ?? projectionToTimingSource(projection);
  const reconciledSubagent =
    matchedSubagent === undefined
      ? null
      : reconcileProjectedSubagentWithShell(matchedSubagent, timingSource);
  const subagentStatus = isSideChat
    ? null
    : reconciledSubagent !== null
      ? normalizeSubagentStatus(reconciledSubagent.status)
      : timingSource !== null
        ? normalizeSubagentStatus(
            timingSource.activityRunStatus ??
              (timingSource.status === "queued" ? "pending" : timingSource.status),
          )
        : null;
  const subagentRunning = subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus);
  const subagentProviderInstanceId = isSideChat
    ? undefined
    : (thread?.modelSelection.instanceId ?? matchedSubagent?.providerInstanceId);
  const subagentProvider =
    subagentProviderInstanceId === undefined
      ? undefined
      : providers?.find((entry) => entry.instanceId === subagentProviderInstanceId);
  const subagentDriver = subagentProvider?.driver ?? matchedSubagent?.driver;
  const stopTarget = isSideChat
    ? null
    : resolvePanelSubagentStopTarget({
        subagent: matchedSubagent,
        childThreadId: threadId,
        childThread: threadMeta,
        active: subagentRunning,
        canOperate,
        canOperateWorkflow,
      });

  const stopSubagent = async () => {
    if (stopTarget === null || stopping) return;
    setStopping(true);
    const result =
      stopTarget.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId: parentRef.environmentId,
            input: stopTarget.input,
          })
        : await interruptTurn({ environmentId: parentRef.environmentId, input: stopTarget.input });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          stopTarget.kind === "workflow"
            ? gt("Could not stop workflow")
            : gt("Could not stop subagent"),
      });
    }
  };

  const subagentTiming =
    subagentStatus === null
      ? null
      : toSubagentElapsedInput({
          status: subagentStatus,
          startedAt:
            reconciledSubagent !== null
              ? reconciledSubagent.startedAt
              : (timingSource?.activityRunStartedAt ?? timingSource?.latestRunStartedAt ?? null),
          completedAt: subagentRunning
            ? null
            : reconciledSubagent !== null
              ? reconciledSubagent.completedAt
              : (timingSource?.latestRunCompletedAt ?? null),
        });
  const showSubagentElapsed =
    subagentTiming !== null && deriveSubagentElapsedMs(subagentTiming, 0) !== null;

  const title =
    thread === null
      ? isSideChat
        ? gt("Side chat")
        : gt("Subagent")
      : isSideChat
        ? thread.title
        : formatSubagentDisplayTitle(thread.title);

  return (
    <div
      data-side-chat-pane={threadId}
      data-testid="side-thread-pane"
      tabIndex={paneFocused || thread === null || renderState === "missing" ? -1 : undefined}
      onFocus={(event) => {
        if (event.target === event.currentTarget) setPaneFocused(true);
      }}
      onBlur={(event) => {
        // Switching windows blurs the pane too, but it stays the active element.
        if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget)
          setPaneFocused(false);
      }}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {isSideChat ? (
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3">
          <h2 className="min-w-0 flex-1 truncate text-xs font-medium" dir={textDirection(title)}>
            {title}
          </h2>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  aria-disabled={!canAddToChat || undefined}
                  onClick={addToChat}
                >
                  <T>Add to chat</T>
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              {canAddToChat
                ? gt("Adds this side chat to the main thread's next message.")
                : gt("Available after the first message.")}
            </TooltipPopup>
          </Tooltip>
          {supportsPromotion ? (
            <Button variant="ghost" size="xs" disabled={!canPromote} onClick={() => void promote()}>
              <T>Promote to thread</T>
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Archive side chat")}
            disabled={!canOperate || shell === null || archiving || promoting}
            onClick={() => void archiveSideChat()}
          >
            <ArchiveIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Close side chat")}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </div>
      ) : (
        <SubagentPaneHeader
          title={title}
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={thread !== null ? props.onOpenInMainView : undefined}
          onClose={props.onClose}
          leading={
            <ThreadRelationshipIcon
              driver={subagentDriver}
              provider={subagentProvider}
              status={subagentStatus}
            />
          }
          trailing={
            <>
              {subagentStatus !== null ? (
                <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                  <span
                    className={
                      subagentRunning
                        ? "text-info"
                        : subagentStatus === "failed"
                          ? "text-destructive"
                          : undefined
                    }
                  >
                    {threadRelationshipStatusLabel(subagentStatus, m)}
                  </span>
                  {showSubagentElapsed && subagentTiming !== null ? (
                    <>
                      <span aria-hidden>·</span>
                      <AgentElapsed agent={subagentTiming} compact />
                    </>
                  ) : null}
                </span>
              ) : null}
              {stopTarget !== null ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={
                        stopTarget.kind === "workflow"
                          ? gt("Stop entire workflow")
                          : gt("Stop subagent")
                      }
                      disabled={stopping}
                      onClick={() => void stopSubagent()}
                    >
                      {stopping ? (
                        <Spinner size="xs" />
                      ) : (
                        <SquareIcon className="size-3 fill-current text-destructive" />
                      )}
                    </Button>
                  }
                  label={
                    stopTarget.kind === "workflow" ? (
                      <T>Stop entire workflow</T>
                    ) : (
                      <T>Stop subagent</T>
                    )
                  }
                  side="bottom"
                />
              ) : null}
            </>
          }
        />
      )}
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          {isSideChat ? (
            <T>This side chat was deleted.</T>
          ) : (
            <T>This thread is no longer available.</T>
          )}
        </p>
      ) : loadFailure !== null && thread === null ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>Could not load this thread</T>
        </p>
      ) : (renderState === "loading" || renderState === "failed") &&
        thread === null ? null : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <div ref={keepFocusInPane} className="contents">
              <ChatView
                environmentId={parentRef.environmentId}
                threadId={threadId}
                routeKind="server"
                embedded={props.parentPanel}
              />
            </div>
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
