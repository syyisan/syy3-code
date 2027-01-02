import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { ThreadTerminalStatusButton, ThreadWorktreeIndicator } from "../ThreadStatusIndicators";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { projectIconTintClassName } from "../../projectIconColors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { useDraggable } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import { type EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  formatWorkingDurationLabel,
  resolveThreadProviderStack,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectIconColor,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightLeftIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FolderGit2Icon,
  GitBranchIcon,
  MessageCircleQuestionIcon,
  PinIcon,
  PinOffIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  UnplugIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

import { useRightPanelStore } from "../../rightPanelStore";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { vcsEnvironment, vcsBranchRevalidation } from "../../state/vcs";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { formatRelativeTime, parseTimestampDate } from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  animateSidebarLayoutChanges,
  hasUnseenCompletion,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  type SidebarSection,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  shouldRecedeSidebarThread,
  resolveWorkingStartedAt,
  useRetainedValue,
  withoutRemovedCheckout,
  useSidebarRowSubscriptionLease,
  setFileDragActive,
} from "../Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "../BranchToolbar.logic";
import {
  ThreadLinkedIssueBadgeControl,
  ThreadPullRequestBadgeControl,
  ThreadPullRequestsMiniList,
  prStatusIndicator,
  resolveThreadPullRequestBadge,
  terminalStatusFromRunningIds,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequestWithSupport,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { useThreadShell } from "../../state/entities";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { shouldShowInstanceBadge, type ProviderInstanceEntry } from "../../providerInstances";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { InlineButton } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  SidebarThreadHostPressureIcon,
  SidebarThreadHostPressureLine,
} from "./SidebarThreadHostPressure";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { visibleClock } from "~/lib/visibleClock";
import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";
import { UserExclamationIcon } from "../UserExclamationIcon";
import {
  arrangeSidebarRow,
  SIDEBAR_CARD_LINES,
  sidebarRowItemFlexClassName,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "./sidebarRowLayout";

// The fields thread rows show. Provider status pushes refresh `checkedAt`,
// status and auth on every provider; leaving those out keeps each
// environment's map, and every memoized row, stable across them.
export type SidebarProviderEntry = Pick<
  ProviderInstanceEntry,
  | "instanceId"
  | "driverKind"
  | "enabled"
  | "displayName"
  | "accentColor"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
>;
function compactSidebarTimeLabel(timestamp: string, nowMs: number, resolve: MessageResolver) {
  const parts = formatRelativeTime(timestamp, nowMs, resolve);
  if (parts === null) return "";
  return parts.suffix === null ? resolve(msg("now", { $context: "relative time" })) : parts.value;
}

function PendingSyncLabel() {
  return (
    <SharedTooltipTrigger
      render={<span />}
      label={<T>Waiting to sync with its environment</T>}
      side="top"
    >
      <T>Pending</T>
    </SharedTooltipTrigger>
  );
}

// Subscribes to the minute tick itself, so only the label re-renders each
// minute. The minute is passed as the clock so it is the formatter's input.
export function RelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return props.timestamp === null
    ? null
    : compactSidebarTimeLabel(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m);
}

export function JumpHintBadge(props: { label: string }) {
  return (
    <Kbd aria-hidden data-jump-hint>
      {props.label}
    </Kbd>
  );
}

// The hint stacks over the slot's hidden contents, so the slot keeps their width and the row
// does not shift under the pointer when the hint is narrower (⌘N on macOS).
export const JUMP_HINT_SLOT_CLASS_NAME =
  "grid justify-items-end [&>*]:col-start-1 [&>*]:row-start-1 [&>:not([data-jump-hint])]:invisible";

function WorkingDuration(props: { environmentId: EnvironmentId; startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  if (Number.isNaN(startedMs)) return null;
  return <WorkingDurationLabel environmentId={props.environmentId} startedMs={startedMs} />;
}

// Self-ticking on the shared clock, keeping the snapshot stable until the displayed duration changes.
function WorkingDurationLabel(props: { environmentId: EnvironmentId; startedMs: number }) {
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - props.startedMs,
    );
  const clock = visibleClock(secondTick, useOwnerWindow());
  const shownMs = useSyncExternalStore(clock.subscribe, readShownMs, readShownMs);
  const messages = useMessages();
  return <span className="tabular-nums">{formatWorkingDurationLabel(shownMs, messages)}</span>;
}

function terminalProcessLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg(
      "{count, plural, one {{count} terminal process running} other {{count} terminal processes running}}",
      { count },
    ),
  );
}

export function SidebarProviderStack(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const stack = resolveThreadProviderStack(props.thread);
  const currentInstanceId = stack[stack.length - 1]!;
  const currentEntry = props.providerEntryByInstanceId.get(currentInstanceId) ?? null;
  if (currentEntry === null) return null;
  const showInstanceBadge = shouldShowInstanceBadge(
    currentEntry,
    props.providerEntryByInstanceId.values(),
  );
  const current = (
    <ProviderInstanceIcon
      driverKind={currentEntry.driverKind}
      displayName={currentEntry.displayName}
      accentColor={currentEntry.accentColor}
      acpRegistryAgentId={currentEntry.acpRegistryAgentId}
      acpRegistryIconUrl={currentEntry.acpRegistryIconUrl}
      showBadge={showInstanceBadge}
      size="compact"
      iconClassName="opacity-60"
    />
  );
  if (stack.length === 1) {
    return <span className="inline-flex shrink-0 items-center">{current}</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      {stack.slice(0, -1).map((instanceId) => {
        const entry = props.providerEntryByInstanceId.get(instanceId);
        if (entry === undefined) return null;
        return (
          <ProviderInstanceIcon
            key={instanceId}
            // The next icon overlaps this one. The mask cuts a circle around that icon's whole box
            // out of it, in rem so the cut follows the interface font size.
            className="-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]"
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName="size-3 opacity-35 grayscale"
          />
        );
      })}
      {current}
    </span>
  );
}

function SidebarThreadTooltip({
  thread,
  project,
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  providerEntryByInstanceId,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: SidebarProviderEntry | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const driverKind = providerEntry?.driverKind ?? null;
  const worktreePath = thread.worktreePath?.trim();
  const previousProviderNames = thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== modelInstanceId)
    .map((instanceId) => providerEntryByInstanceId.get(instanceId)?.displayName ?? instanceId);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const gt = useGT();
  const m = useMessages();
  return (
    <ThreadHoverCard
      title={thread.title}
      footer={
        supportsMultiplePullRequests &&
        thread.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
          <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
            <ThreadPullRequestsMiniList pullRequests={thread.pullRequests} />
          </div>
        ) : null
      }
    >
      {projectDisplayName ? (
        <div className="flex min-w-0 items-center gap-2">
          {project ? <ProjectFavicon project={project} className="size-3 shrink-0" /> : null}
          <div className="min-w-0 truncate text-foreground/75" dir="auto">
            {projectDisplayName}
          </div>
        </div>
      ) : null}
      {environmentLabel ? (
        <div className="flex min-w-0 items-center gap-2">
          <EnvironmentMachineIcon
            kind={environmentMachine}
            className="size-3 shrink-0 stroke-muted-foreground"
          />
          <div className="min-w-0 truncate text-foreground/75" dir="auto">
            {environmentLabel}
          </div>
        </div>
      ) : null}
      {thread.branch ? (
        <div className="flex min-w-0 items-center gap-2">
          <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={thread.branch} className="flex" />
        </div>
      ) : null}
      {worktreePath ? (
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2Icon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={formatWorktreePathForDisplay(worktreePath)} className="flex" />
        </div>
      ) : null}
      <SidebarThreadHostPressureLine environmentId={thread.environmentId} threadId={thread.id} />
      {branchMismatch ? (
        <div className="flex min-w-0 items-start gap-2 text-warning">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
          <div className="min-w-0 flex-1 wrap-break-word">
            <T>You're currently checked out on another branch.</T>
          </div>
        </div>
      ) : null}
      {driverKind ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProviderInstanceIcon
            driverKind={driverKind}
            displayName={
              providerEntry?.displayName ?? thread.runtime?.providerName ?? modelInstanceId
            }
            accentColor={providerEntry?.accentColor}
            acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
            acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
            showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
            badgeContent="none"
            badgeClassName="h-2 min-w-2 px-0"
            iconClassName="size-3 shrink-0 opacity-60"
          />
          <div className="min-w-0 truncate text-foreground/75">
            {showInstanceBadge && providerEntry
              ? `${modelLabel} · ${providerEntry.displayName}`
              : modelLabel}
          </div>
        </div>
      ) : null}
      {previousProviderNames.length > 0 ? (
        <div className="flex min-w-0 items-center gap-2">
          <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <div className="min-w-0 truncate text-foreground/75">
            <T>
              Handed off from <Var>{previousProviderNames.join(", ")}</Var>
            </T>
          </div>
        </div>
      ) : null}
      {terminalStatus ? (
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon aria-hidden className={cn("size-3 shrink-0", terminalStatus.colorClass)} />
          <div className="min-w-0 truncate text-foreground/75">
            {terminalProcessLabel(terminalProcessCount, m)}
          </div>
        </div>
      ) : null}
      {thread.runtime?.lastError ? (
        <div
          className={cn(
            "flex min-w-0 items-center gap-2",
            thread.runtime.lastErrorClass === "usage_limit" ? "text-warning" : "text-error",
          )}
        >
          <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
          <div className="min-w-0 truncate">
            {thread.runtime.lastErrorClass === "usage_limit"
              ? gt("Usage limit reached")
              : gt("Error occurred")}
          </div>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}

function SnoozeMenuButton(props: {
  prepare: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId } = props;
  const gt = useGT();
  const messages = useMessages();
  // Keep a native tab stop in every row. A reverse Tab or direct focus can
  // land on the button before the row has ever been hovered or focused.
  const transferFocus = useRef(false);
  const ready = props.prepare || open;
  // Attach only to the prepared trigger so cold rows need no layout effect.
  const restoreFocus = (button: HTMLButtonElement | null) => {
    if (!button || !transferFocus.current) return;
    transferFocus.current = false;
    const doc = button.ownerDocument;
    if (!doc.activeElement || doc.activeElement === doc.body) {
      button.focus({ preventScroll: true });
    }
  };
  const button = (
    <button
      type="button"
      ref={ready ? restoreFocus : undefined}
      {...(!ready && {
        "aria-haspopup": "menu" as const,
        "aria-expanded": false,
        onFocus: (event: ReactFocusEvent<HTMLButtonElement>) => {
          const node = event.currentTarget;
          transferFocus.current = node.ownerDocument.activeElement === node;
        },
        onBlur: () => {
          transferFocus.current = false;
        },
        // A press can arrive before pointerover commits. Keep touch taps on
        // the native button through click, without opening on a scroll gesture.
        onPointerDown: (event: ReactPointerEvent) => {
          if (event.pointerType === "touch" || event.button !== 0 || !event.isPrimary) return;
          // Replacing this button can retarget the compatibility mousedown to the
          // row, which dismisses the menu we just opened.
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(true);
        },
        onMouseDown: (event: ReactMouseEvent) => event.preventDefault(),
      })}
      aria-label={gt("Snooze thread")}
      onClick={(event) => {
        event.stopPropagation();
        if (!ready) onOpenChange(true);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className="inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
    />
  );
  const trigger = (
    <SharedTooltipTrigger
      render={ready ? <MenuTrigger render={button} /> : button}
      label={<T>Snooze thread</T>}
    >
      <ClockIcon className="size-3" />
    </SharedTooltipTrigger>
  );
  if (!ready) return trigger;
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      {trigger}
      <MenuPopup side="bottom" align="end">
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              const picked = pickSnoozePreset(presets, preset.id, timestampFormat, environmentId);
              if (picked) onSnooze(picked);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze(environmentId);
            if (choice) onSnooze(choice);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

export const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";
/** Stronger inside a colored group, whose own tint mutes the amber. */
const groupedDraftSurfaceClassName = "bg-warning/8 hover:bg-warning/12";
export const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

// useSortable memoizes on its `disabled` object, so a fresh one per render
// re-renders every row and marker on each sidebar update.
export const SIDEBAR_SORTABLE_DRAG_DISABLED = { draggable: true } as const;
const SIDEBAR_SORTABLE_DRAG_ENABLED = { draggable: false } as const;

// Takes the row's props rather than a render function: a closure from the
// sidebar body is new on every sidebar render, which rebuilt the bag and
// re-rendered every memoized row with it.
export function SortableThreadRow(
  props: Omit<SidebarThreadRowProps, "sortable"> & {
    sortableId: string;
    sortableDisabled: boolean;
    contextDrag: boolean;
  },
) {
  const { sortableId, sortableDisabled, contextDrag, ...rowProps } = props;
  const canOperateThread = useEnvironmentScope(
    rowProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !canOperateThread
        ? SIDEBAR_SORTABLE_DRAG_DISABLED
        : SIDEBAR_SORTABLE_DRAG_ENABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = {
    listeners,
    setNodeRef,
    transform: contextDrag ? null : transform,
    transition: contextDrag && isDragging ? "transform 150ms ease-out" : transition,
    isDragging: isDragging && !contextDrag,
  };
  // The sidebar arranges rows from quiet shells, which hold still while a
  // thread streams; reading the live shell here re-renders only this row.
  const liveThread = useThreadShell(
    scopeThreadRef(rowProps.thread.environmentId, rowProps.thread.id),
  );
  // A runtime on the arranged copy but not the run-less live shell is the list's launch overlay.
  const thread =
    liveThread === null
      ? rowProps.thread
      : rowProps.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  // Keyed by variant so a card/slim switch remounts the row.
  return <SidebarThreadRow key={rowProps.variant} {...rowProps} thread={thread} sortable={bag} />;
}
export type SidebarSweepAction = "settle" | "unsettle" | "unsnooze";
const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      <T>Pin</T>
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      <T>Unpin</T>
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      <T>Settle</T>
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      <T>Un-settle</T>
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      <T>Wake</T>
    </>
  ),
};

const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: MessageCircleQuestionIcon,
  action: UserExclamationIcon,
  request: UserRoundIcon,
  approval: ShieldQuestionIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
  woke: AlarmClockIcon,
} as const;

function TopStatusIcon(props: { icon: keyof typeof TOP_STATUS_ICONS; className: string }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  return <Icon aria-hidden className={cn("shrink-0", props.className)} />;
}

/** A thread row's status and its badge. A null `topStatus` leaves the badge's place to the time. */
export function resolveSidebarThreadStatus(
  thread: SidebarThreadSummary,
  lastVisitedAt: string | undefined,
  wokeAt: string | null,
  resolve: MessageResolver,
) {
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveSidebarRowStatus({ ...thread, lastVisitedAt });
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const runStatus =
    status === "preparing" || status === "working"
      ? {
          label:
            status === "preparing"
              ? resolve(msg("Setting up"))
              : thread.goal?.status === "active"
                ? resolve(msg("Goal", { $context: "thread status: working on a goal" }))
                : resolve(msg("Working", { $context: "thread status" })),
          icon: "working" as const,
          className: "text-info-foreground",
        }
      : status === "waiting"
        ? {
            label: resolve(msg("Waiting", { $context: "thread status" })),
            icon: "waiting" as const,
            className: "text-muted-foreground",
          }
        : status === "approval"
          ? {
              label: resolve(msg("Approval", { $context: "thread status: needs approval" })),
              icon: "approval" as const,
              className: "text-warning-foreground",
            }
          : status === "input"
            ? {
                label: resolve(msg("Input", { $context: "thread status: needs user input" })),
                icon: "input" as const,
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : status === "action"
              ? {
                  label: resolve(
                    msg("Needs you", {
                      $context:
                        "thread status: the agent waits until the user does something outside the thread",
                    }),
                  ),
                  icon: "action" as const,
                  className: "text-indigo-600 dark:text-indigo-300",
                }
              : status === "request"
                ? {
                    label: resolve(msg("Request", { $context: "thread status: guest request" })),
                    icon: "request" as const,
                    className: "text-guest-foreground",
                  }
                : status === "limited"
                  ? {
                      label: resolve(msg("Limited", { $context: "thread status: usage limited" })),
                      icon: "failed" as const,
                      className: "text-warning-foreground",
                    }
                  : status === "failed"
                    ? {
                        label: resolve(msg("Failed", { $context: "thread status" })),
                        icon: "failed" as const,
                        className: "text-error-foreground",
                      }
                    : isWoke
                      ? {
                          label: resolve(
                            msg("Woke", { $context: "thread status: woke from snooze" }),
                          ),
                          icon: "woke" as const,
                          className: "text-warning-foreground",
                        }
                      : isUnread
                        ? {
                            label: resolve(msg("Done", { $context: "thread status" })),
                            icon: "done" as const,
                            className: "text-success-foreground",
                          }
                        : null;
  const topStatus =
    status === "connecting" || status === "reconnecting" || status === "offline"
      ? {
          label:
            status === "connecting"
              ? resolve(msg("Connecting"))
              : status === "reconnecting"
                ? resolve(msg("Reconnecting"))
                : resolve(msg("Offline")),
          icon: "connection" as const,
          className: "text-muted-foreground",
        }
      : runStatus;
  return { isUnread, isWoke, status, topStatus };
}

/** The badge itself, with the running time of a thread that is working or waiting. */
export function ThreadTopStatusLabel(props: {
  topStatus: NonNullable<ReturnType<typeof resolveSidebarThreadStatus>["topStatus"]>;
  status: ReturnType<typeof resolveSidebarThreadStatus>["status"];
  thread: Pick<SidebarThreadSummary, "environmentId" | "latestRun" | "runtime">;
}) {
  const { topStatus, status, thread } = props;
  const durationStart =
    status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(thread)
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : null;
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
      <TopStatusIcon icon={topStatus.icon} className="size-4" />
      {topStatus.label}
      {durationStart !== null ? (
        <span aria-hidden>
          <WorkingDuration environmentId={thread.environmentId} startedAt={durationStart} />
        </span>
      ) : null}
    </span>
  );
}

// By nesting depth. Each step is wide enough to tell the levels apart in the narrowest sidebar.
const GROUP_ROW_INSET = ["ps-5", "ps-8", "ps-11"] as const;
const GROUP_RAIL_START = ["start-3", "start-6", "start-9"] as const;

type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's environment and PR line under it.
  variant: "card" | "slim" | "folder" | "folder-multiline";
  /** Folder rows of a thread group: the heading above the group's first row. */
  groupHeading?: ReactNode;
  /** The group is collapsed, so its first row shows only the heading. */
  groupCollapsed?: boolean | undefined;
  /** Folder rows of a thread group whose threads are in different projects. */
  showProjectIcon?: boolean | undefined;
  /** Rows of a thread group: whether this is the group's last row. */
  lastInGroup?: boolean | undefined;
  /** Rows of a thread group: how deep the row nests under the thread that launched it. */
  groupDepth?: number | undefined;
  /** Rows of a thread group: the connector lines that go on below this row (see `NestedMember`). */
  groupRails?: number | undefined;
  /** Rows of a thread group: the open thread is in this group. */
  activeGroup?: boolean | undefined;
  /** Rows of a thread group: the group's color, drawn behind the row. */
  groupTint?: ProjectIconColor | undefined;
  /** How the row arranges its items; null draws the stock row. */
  layout: SidebarRowLayout | null;
  /** The settings preview: a sample thread the server does not know, so the row looks nothing up. */
  preview?: boolean | undefined;
  navigationParent?: string | undefined;
  /** Read by the list motion, which fades a row that moves into or out of Working. */
  section?: SidebarSection | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  pinningSupported: boolean;
  multiplePullRequestsSupported: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  dragOverPinned: boolean;
  sweepAction: SidebarSweepAction | null;
  snoozeWakeLabelText: string | null;
  wokeAt: string | null;
  isActive: boolean;
  // Set on the active row only; scrolls it into view when a reveal is owed.
  revealRef?: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
  // Unlike isActive, never true for the ancestor standing in for an open
  // subagent: drafts and PR clicks care about which composer is on screen.
  isRouteThread: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  readOpensPullRequestsInRightPanel: () => boolean;
  jumpLabel: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  projectShortName?: string | null;
  showProviderIcon?: boolean | undefined;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onUnpin: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
};

// Mounted only while renaming, so each rename starts uncommitted.
function ThreadRenameInput(props: {
  title: string;
  savedTitle: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input before or as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  // The narrow sidebar's sheet takes focus when a focused input is removed, so move it to the row
  // first. The row's details card stays off until the rename closes; there it would cover the next
  // row. In the wide sidebar, sidebarTree restores focus.
  const settle = (input: HTMLInputElement) => {
    settledRef.current = true;
    input
      .closest<HTMLElement>('[data-mobile="true"] [data-sidebar-row]')
      ?.focus({ preventScroll: true });
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settle(event.currentTarget);
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settle(event.currentTarget);
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt("Thread title")}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={({ currentTarget }) => {
        // Moving to another section remounts the row mid-edit; selecting then would let the next
        // key replace what was typed.
        if (props.title === props.savedTitle) currentTarget.select();
        else currentTarget.setSelectionRange(props.title.length, props.title.length);
      }}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground",
        props.className,
      )}
    />
  );
}

function SidebarRowBranch(props: {
  thread: SidebarThreadSummary;
  worktreePath: string | null;
  isRepo: boolean;
  compact: boolean;
  className: string;
}) {
  const gt = useGT();
  const label =
    props.thread.branch ||
    (props.isRepo || props.worktreePath === null
      ? gt("Detached HEAD")
      : formatWorktreePathForDisplay(props.worktreePath));
  const worktree =
    props.worktreePath === null ? null : <ThreadWorktreeIndicator thread={props.thread} />;
  if (!props.compact) {
    return (
      <span className={cn("flex items-center gap-1.5", props.className)}>
        {worktree}
        <span className="flex min-w-0">
          <MiddleTruncate value={label} showTitle={false} />
        </span>
      </span>
    );
  }
  // A worktree's own icon names its branch too, so icon only keeps it for worktree threads.
  return (
    worktree ?? (
      <SharedTooltipTrigger
        render={
          <span role="img" aria-label={label} className="inline-flex shrink-0 items-center" />
        }
        side="top"
        label={<bdi dir="ltr">{label}</bdi>}
      >
        <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
      </SharedTooltipTrigger>
    )
  );
}

function SidebarRowSubagents(props: { count: number }) {
  const gt = useGT();
  const label = gt("{count, plural, one {# subagent running} other {# subagents running}}", {
    count: props.count,
  });
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs"
        />
      }
      side="top"
      label={label}
    >
      <BotIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      {props.count}
    </SharedTooltipTrigger>
  );
}

const NO_INTENT_PREFETCH = {
  onPointerEnter: undefined,
  onPointerLeave: undefined,
  onPointerDown: undefined,
} as const;

// The compact provider's account tab ring reaches past the icon's right edge, and the tab hangs
// below it. A clipped line ending in it keeps room past its right edge without moving its items.
const LINE_BADGE_ROOM_CLASS_NAME = "-mr-0.75 pr-0.75";

// Beside a title that may wrap, the smaller items center on its first line.
const WRAPPED_TITLE_LINE_CLASS_NAME = "items-start [&>:not([data-row-title])]:mt-0.5";
const CARD_MARKS_CLASS_NAME = "flex h-4 shrink-0 items-center gap-1.5 empty:hidden";
const TITLE_TOKEN: SidebarRowToken = { id: "title", form: null, key: "title" };

export const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onAcknowledgeWoke,
    onFileDropThreads,
    onRenameTitleChange,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    readOpensPullRequestsInRightPanel,
    renamingTitle,
    thread,
    variant,
    variantAction,
    layout,
  } = props;
  const hides = (id: SidebarRowItemId) =>
    layout !== null && layout.hidden.some((token) => token.id === id);
  // Slim rows, one-line folder rows and group rows keep their own drawing and only leave hidden
  // items out; a card, and a folder row with a second line, arranges itself by the layout.
  const arranged =
    variant === "card" || (variant === "folder-multiline" && props.lastInGroup === undefined)
      ? layout
      : null;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const canTriageThread = !useEnvironmentScopeDenied(
    thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const { leaseLiveStatus: leased, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isActive,
  );
  const leaseLiveStatus = leased && !props.preview;
  const { revealRef } = props;
  const rowRef = (row: HTMLElement | null) => {
    const stopReveal = row === null ? undefined : revealRef?.(row, threadKey);
    const releaseLease = leaseRowRef(row);
    if (!stopReveal) return releaseLease;
    return () => {
      stopReveal();
      releaseLease?.();
    };
  };
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: props.preview ? null : thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const terminalProcessCount = runningTerminalIds.length;
  const hasUnsentDraft = useThreadHasUnsentDraft(props.isRouteThread ? null : threadRef);
  const handleDiscardDraftClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    discardComposerDraft(threadRef);
  };

  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const linkedPullRequestStatus = useLinkedThreadPullRequestWithSupport(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
    props.multiplePullRequestsSupported,
  );
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = props.multiplePullRequestsSupported;
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;

  const { isUnread, isWoke, status, topStatus } = resolveSidebarThreadStatus(
    thread,
    lastVisitedAt,
    props.wokeAt,
    messages,
  );
  const shouldRecede = shouldRecedeSidebarThread({
    status,
    isUnread,
    isWoke,
    isActive: props.isActive,
    isSelected,
  });
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider, messages);

  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : thread.modelSelection.model;

  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      project={props.project}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntry={providerEntry}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      showInstanceBadge={showInstanceBadge}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      terminalStatus={terminalStatus}
      terminalProcessCount={terminalProcessCount}
    />
  );

  const threadPrefetch = useThreadIntentPrefetch(threadRef);
  const intentPrefetch = props.preview ? NO_INTENT_PREFETCH : threadPrefetch;
  const handleClick = (event: ReactMouseEvent) => {
    onThreadClick(event, threadRef);
  };
  const handleAcknowledgeWokeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (props.wokeAt === null) return;
    onAcknowledgeWoke(threadRef, props.wokeAt);
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(threadRef, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "F2" &&
      !isRenaming &&
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      onStartRename(threadRef, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    // Enter held to save a rename keeps repeating on the row, which takes focus back.
    if (!event.repeat) onThreadActivate(threadRef);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
      isRenaming ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    onStartRename(threadRef, thread.title);
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => {
          onFileDropThreads(threadRef, files);
        },
        addFolders: () => {},
      })
    : null;
  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onSettle(threadRef);
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    onActionSweepStart(threadRef, variantAction, event.nativeEvent);
  };
  const handleUnsettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsettle(threadRef);
  };
  const handleUnsnoozeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsnooze(threadRef);
  };
  const handleUnpinClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnpin(threadRef);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    onSnooze(threadRef, preset);
  };
  // Defer each menu root until the first interaction with its row. Keep it
  // mounted from then on so the menu owns the original press and key events.
  const [snoozePrepared, setSnoozePrepared] = useState(false);
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // If the turn isn't queued even at zero message age, no clock reading
  // could make it queued. Skip the clock reset and its extra render as the
  // thread streams. Otherwise keep the clock in state so the compiler can't freeze it.
  const snoozeGateKey = hasQueuedTurnStart(thread, { now: thread.latestUserMessageAt ?? "" })
    ? thread
    : null;
  const readSnoozeGateClock = () => ({ key: snoozeGateKey, now: new Date().toISOString() });
  const [snoozeGateClock, setSnoozeGateClock] = useState(readSnoozeGateClock);
  // An updater, so the compiler cannot reuse the first reading (see useNowAfter).
  if (snoozeGateClock.key !== snoozeGateKey) setSnoozeGateClock(readSnoozeGateClock);
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  // A gate still closed past its expiry is held by runtime status, not time,
  // so no clock tick can open it.
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canTriageThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const prepareSnooze =
    showSnoozeButton && !snoozePrepared
      ? (event: ReactPointerEvent | ReactFocusEvent) => {
          if (!("pointerType" in event) || event.pointerType !== "touch") setSnoozePrepared(true);
        }
      : undefined;
  const handleSnoozeOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setSnoozePrepared(true);
    setSnoozeMenuOpen(nextOpen);
  };
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const handlePrClick = (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => {
    const url = targetUrl ?? pr?.url ?? currentLinkedPr?.url;
    if (!url) return;
    const showInRightPanel = targetUrl !== undefined || readOpensPullRequestsInRightPanel();
    const openedInRightPanel = openPrLink(event, url, showInRightPanel ? threadRef : undefined);
    if (openedInRightPanel && showInRightPanel && !props.isRouteThread) {
      onThreadActivate(threadRef);
    }
  };

  const rowSurfaceClassName = cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    variantAction === "unsettle" &&
      !props.isActive &&
      "[&:not(:hover):not(:focus-within)_*:not(.live-activity-focus_*)]:text-secondary-label",
    props.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : isSelected || props.sweepAction !== null
        ? "bg-sidebar-row-selected text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
        : hasUnsentDraft
          ? cn(
              props.groupTint ? groupedDraftSurfaceClassName : draftSurfaceClassName,
              "text-sidebar-foreground",
            )
          : shouldRecede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    shouldRecede &&
      (status === "preparing" || status === "working") &&
      "opacity-70 transition-opacity hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
    isFileDragOver && "ring-1 ring-inset ring-primary/70",
    isFileDragOver && !props.isActive && !isSelected && "bg-sidebar-row-hover",
    props.sortable?.isDragging &&
      "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
  );
  const sortable = props.sortable;
  const sortableStyle: CSSProperties | undefined = sortable
    ? {
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
        // A zero-height boundary also makes dnd-kit scale the source to
        // zero. Only projected peers use scaleY as a visibility sentinel.
        visibility:
          !sortable.isDragging && sortable.transform?.scaleY === 0
            ? ("hidden" as const)
            : undefined,
      }
    : undefined;
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: sortableStyle,
        ...sortable.listeners,
      }
    : {};
  const destinationVerb = sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const dragDestination =
    destinationVerb !== null ? (
      <span
        role="status"
        className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
      >
        {dropVerbBadge[destinationVerb]}
      </span>
    ) : null;

  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: pendingSync ? gt("Pending") : (topStatus?.label ?? null),
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches =
    variant !== "card" ||
    arranged === null ||
    !SIDEBAR_CARD_LINES.some(
      (line) =>
        arranged[line].some((token) => token.id === "title") &&
        arranged[line].some((token) => token.id === "spacer"),
    );
  const titleWraps =
    variant === "card" &&
    arranged !== null &&
    SIDEBAR_CARD_LINES.some((line) =>
      arranged[line].some((token) => token.id === "title" && token.form === "wrap"),
    );
  const title = isRenaming ? (
    <ThreadRenameInput
      title={renamingTitle}
      savedTitle={thread.title}
      onTitleChange={onRenameTitleChange}
      onCommit={() => onCommitRename(threadRef, renamingTitle)}
      onCancel={onCancelRename}
      // Card lines clip their overflow, so only padded slim and folder rows can let the frame bleed.
      // Stretched on an arranged line, so a spacer beside it cannot take half the field.
      className={cn(
        arranged !== null && sidebarRowItemFlexClassName(TITLE_TOKEN, true),
        variant !== "card" && "-mx-1",
      )}
    />
  ) : (
    <span
      ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        arranged === null
          ? "min-w-0 flex-auto"
          : sidebarRowItemFlexClassName(TITLE_TOKEN, titleStretches),
        "text-start text-sm transition-opacity motion-reduce:transition-none",
        shouldRecede ? "font-normal" : "font-medium",
        isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : variant !== "slim"
            ? cn(
                titleWraps ? "line-clamp-2 wrap-break-word whitespace-normal" : "truncate",
                shouldRecede
                  ? "text-sidebar-foreground/75 group-hover/sidebar-row:text-sidebar-foreground group-focus-visible/sidebar-row:text-sidebar-foreground"
                  : status === "failed" && !isUnread && !isWoke
                    ? "text-sidebar-foreground/95"
                    : "text-sidebar-foreground",
              )
            : cn(
                "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                shouldRecede
                  ? "text-secondary-label"
                  : props.isActive ||
                      isWoke ||
                      status === "input" ||
                      status === "action" ||
                      status === "request"
                    ? "text-foreground"
                    : isUnread
                      ? "text-muted-foreground"
                      : "text-secondary-label/70",
              ),
      )}
      dir={textDirection(thread.title)}
      data-row-title={titleWraps ? "" : undefined}
    >
      {thread.title}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
      ) : null}
    </span>
  );

  const prBadgeShape = supportsMultiplePullRequests
    ? resolveThreadPullRequestBadge(thread.pullRequests)
    : null;
  const openLinkedItems = () => {
    useRightPanelStore.getState().open(threadRef, "pull-requests");
    if (!props.isRouteThread) onThreadActivate(threadRef);
  };
  const prBadge =
    !hides("pullRequest") && (prBadgeShape?.kind === "stack" || pr || currentLinkedPr) ? (
      <ThreadPullRequestBadgeControl
        render={<InlineButton />}
        badge={prBadgeShape}
        pullRequests={thread.pullRequests}
        number={pr?.number ?? currentLinkedPr?.number}
        url={pr?.url ?? currentLinkedPr?.url}
        status={prStatus}
        onOpenList={openLinkedItems}
        onOpenPullRequest={handlePrClick}
        side="right"
        showDetails={!props.preview}
      />
    ) : null;
  const issueBadge =
    !hides("issues") && (thread.issues?.length ?? 0) > 0 ? (
      <ThreadLinkedIssueBadgeControl
        // Starts from the capped width (icon and 4rem of key) and takes the free room before the
        // line's flex-auto text does, so a long key never squeezes a label.
        render={
          <InlineButton
            className={cn(
              "min-w-0 max-w-max",
              // Arranged text starts from nothing, so the key only takes what the text leaves over.
              arranged === null ? "grow-[100]" : "grow-[10]",
              "basis-[4.875rem]",
            )}
          />
        }
        capText={false}
        environmentId={thread.environmentId}
        threadRef={threadRef}
        issues={thread.issues ?? []}
        liveStatus={leaseLiveStatus}
        onOpenList={openLinkedItems}
        onActivate={() => {
          if (!props.isRouteThread) onThreadActivate(threadRef);
        }}
        side="right"
        showDetails={!props.preview}
      />
    ) : null;
  const showsTerminals = runningTerminalIds.length > 0 && !hides("terminals");
  const terminalStatusIcon = hides("terminals") ? null : (
    <ThreadTerminalStatusButton
      threadRef={threadRef}
      terminalIds={runningTerminalIds}
      onThreadActivate={onThreadActivate}
    />
  );
  const draftIndicator = hasUnsentDraft ? (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt("Unsent draft")}
          data-testid={`sidebar-draft-indicator-${thread.id}`}
          className="inline-flex shrink-0 items-center"
        />
      }
      label={<T>Unsent draft</T>}
      side="top"
    >
      <SquarePenIcon aria-hidden className={draftPenClassName} />
    </SharedTooltipTrigger>
  ) : null;
  const showPin =
    props.isPinned && (!sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const pinIndicator = showPin ? (
    props.pinningSupported && canOperateThread && !sortable?.isDragging ? (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt("Unpin thread")}
            onClick={handleUnpinClick}
            className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={<T>Unpin thread</T>}
      >
        <PinIcon
          aria-hidden
          className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
        />
        <PinOffIcon
          aria-hidden
          className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
        />
      </SharedTooltipTrigger>
    ) : (
      <PinIcon
        aria-label={gt("Pinned")}
        role="img"
        className="size-3 shrink-0 text-muted-foreground/65"
      />
    )
  ) : null;

  const hostPressureIcon = (
    <SidebarThreadHostPressureIcon environmentId={thread.environmentId} threadId={thread.id} />
  );

  const environmentLabel = hides("environment") ? null : props.environmentLabel;
  const providerStack =
    props.showProviderIcon === false || hides("agents") ? null : (
      <SidebarProviderStack
        thread={thread}
        providerEntryByInstanceId={props.providerEntryByInstanceId}
      />
    );

  const diff = latestRunDiff(thread);
  // Only the trailing icons would remain, so the row moves them to the title line instead.
  const metaLineEmpty =
    environmentLabel === null &&
    prBadge === null &&
    issueBadge === null &&
    diff === null &&
    !showsTerminals;
  const stockMetaLine = metaLineEmpty ? null : (
    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-secondary-label text-xs">
      {environmentLabel !== null ? (
        <>
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.environmentMachine}
            className="size-3.5 shrink-0 text-icon-muted"
          />
          <span className="min-w-0 flex-auto truncate" dir="auto">
            {environmentLabel}
          </span>
        </>
      ) : (
        <span className="flex-1" />
      )}
      {terminalStatusIcon}
      {prBadge}
      {issueBadge}
      {diff ? (
        <span className="shrink-0 font-mono">
          <span className="text-diff-addition-foreground">+{formatDiffCount(diff.insertions)}</span>{" "}
          <span className="text-diff-deletion-foreground">−{formatDiffCount(diff.deletions)}</span>
        </span>
      ) : null}
      <span
        aria-hidden
        className="pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1"
      >
        {providerStack}
      </span>
    </div>
  );
  const titleLineIcons = metaLineEmpty ? (
    <span aria-hidden className="inline-flex shrink-0 items-center gap-1">
      {providerStack}
    </span>
  ) : null;

  // The status takes the time's place, wherever the layout puts the time.
  const cardStatus = pendingSync ? (
    <PendingSyncLabel />
  ) : topStatus ? (
    isWokeStatus ? (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt("Dismiss Woke notification")}
            onClick={handleAcknowledgeWokeClick}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              topStatus.className,
            )}
          >
            <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
            <span role="status">{topStatus.label}</span>
          </button>
        }
        label={<T>Dismiss Woke notification</T>}
        side="top"
      />
    ) : (
      // Not a live region: a collapsed sidebar is inert, so BackgroundThreadAnnouncer and the open
      // thread's timeline speak status changes instead.
      <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
    )
  ) : null;

  const arrangedItem = (token: SidebarRowToken): ReactNode => {
    const textClassName = cn(
      "text-secondary-label text-xs",
      sidebarRowItemFlexClassName(token, titleStretches),
    );
    switch (token.id) {
      case "projectIcon":
        return props.project ? (
          <ProjectFavicon project={props.project} className="size-4 shrink-0" />
        ) : null;
      case "projectName":
        return props.projectDisplayName ? (
          <span className={cn("truncate font-normal", textClassName)} dir="auto">
            {props.projectDisplayName}
          </span>
        ) : null;
      case "environment": {
        if (environmentLabel === null) return null;
        const icon = (
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.environmentMachine}
            className="size-3.5 shrink-0 text-icon-muted"
          />
        );
        return token.form === "compact" ? (
          <SharedTooltipTrigger
            render={
              <span
                role="img"
                aria-label={environmentLabel}
                className="inline-flex shrink-0 items-center"
              />
            }
            side="top"
            label={environmentLabel}
          >
            {icon}
          </SharedTooltipTrigger>
        ) : (
          <span className={cn("flex items-center gap-1.5", textClassName)}>
            {icon}
            <span className="min-w-0 truncate" dir="auto">
              {environmentLabel}
            </span>
          </span>
        );
      }
      case "branch": {
        const path = props.project?.isScratch ? null : checkoutThread.worktreePath?.trim() || null;
        return checkoutThread.branch || path !== null ? (
          <SidebarRowBranch
            thread={checkoutThread}
            worktreePath={path}
            isRepo={visibleGitStatus?.isRepo !== false}
            compact={token.form === "compact"}
            className={textClassName}
          />
        ) : null;
      }
      case "terminals":
        return showsTerminals ? terminalStatusIcon : null;
      case "subagents": {
        const count = thread.pendingBackgroundTasks.filter(
          (task) => task.kind === "subagent",
        ).length;
        return count > 0 ? <SidebarRowSubagents count={count} /> : null;
      }
      case "pullRequest":
        return prBadge;
      case "issues":
        return issueBadge;
      case "agents":
        return providerStack === null ? null : (
          <span aria-hidden className="pointer-events-none inline-flex shrink-0 items-center">
            {providerStack}
          </span>
        );
      case "spacer":
        return (
          <span
            className={cn(
              sidebarRowItemFlexClassName(token, titleStretches),
              // An empty spacer still adds a gap, which would cut a truncated title short.
              variant === "card" && "-ml-1.5",
            )}
          />
        );
      case "time":
        return (
          // Inline, the status shrinks last rather than spilling, and its icon matches the line.
          <span className="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums [&_svg]:size-3.5">
            {cardStatus ?? <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />}
          </span>
        );
      case "title":
        return (
          <>
            {title}
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                <T>Regenerating title</T>
              </span>
            ) : null}
          </>
        );
    }
  };
  const arrangedNodes =
    arranged === null
      ? null
      : new Map(
          SIDEBAR_CARD_LINES.flatMap((line) =>
            arranged[line].map((token) => [token.key, arrangedItem(token)] as const),
          ),
        );
  const arrangement =
    arranged === null || arrangedNodes === null
      ? null
      : arrangeSidebarRow(arranged, {
          folder: variant !== "card",
          hasContent: (token) => arrangedNodes.get(token.key) != null,
        });
  const arrangedLine = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.map((token) => {
      const node = arrangedNodes?.get(token.key) ?? null;
      return node === null ? null : <Fragment key={token.key}>{node}</Fragment>;
    });
  const metaLine =
    arrangement === null ? (
      stockMetaLine
    ) : arrangement.lines.bottom === null ? null : (
      <div
        className={cn(
          // A kept line holds its height with nothing on it. Clipped across only: the line can be
          // shorter than the provider badge's reach below the icon.
          "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs",
          LINE_BADGE_ROOM_CLASS_NAME,
          variant === "card" &&
            arrangement.titleLine === "bottom" &&
            (arrangement.titleWraps
              ? arrangement.titleGrows
                ? cn("min-h-5", WRAPPED_TITLE_LINE_CLASS_NAME)
                : cn("h-10", WRAPPED_TITLE_LINE_CLASS_NAME)
              : "h-5"),
        )}
      >
        {arrangedLine(arrangement.lines.bottom)}
      </div>
    );

  if (variant !== "card") {
    const multiline = variant === "folder-multiline";
    const inFolder = variant === "folder" || multiline;
    const grouped = props.lastInGroup !== undefined;
    const groupDepth = props.groupDepth ?? 0;
    const groupRails = props.groupRails ?? 0;
    const rowTooltip = (
      <ThreadHoverCardTrigger
        card={detailsTooltip}
        disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={threadKey}
            data-sidebar-parent={props.navigationParent}
            aria-label={accessibility.label}
            aria-current={accessibility.current}
            data-testid={inFolder ? "sidebar-row-folder" : "sidebar-row-slim"}
            aria-busy={isRegeneratingTitle || undefined}
            className={cn(
              rowSurfaceClassName,
              multiline
                ? "flex flex-col justify-center px-2.5 py-1.5"
                : "flex h-9 items-center gap-2.5 px-2.5",
              // Lines titles up with the folder name, past its chevron and icon.
              grouped ? "ps-3" : inFolder && "ps-9",
              // The hint sizes the content box, so it leaves out the block padding.
              grouped && "[content-visibility:auto]",
              grouped &&
                (!multiline
                  ? "[contain-intrinsic-size:auto_--spacing(9)]"
                  : metaLine !== null
                    ? "[contain-intrinsic-size:auto_--spacing(10.5)]"
                    : "[contain-intrinsic-size:auto_--spacing(6)]"),
            )}
            onClick={handleClick}
            onFocusCapture={prepareSnooze}
            onPointerOverCapture={prepareSnooze}
            onPointerEnter={intentPrefetch.onPointerEnter}
            onPointerLeave={intentPrefetch.onPointerLeave}
            onPointerDown={intentPrefetch.onPointerDown}
            onDoubleClick={handleDoubleClick}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
          />
        }
      >
        {/* `contents` keeps one-line rows a single flex row. */}
        <div className={multiline ? "flex h-6 min-w-0 items-center gap-2.5" : "contents"}>
          {(inFolder && !props.showProjectIcon) || hides("projectIcon") ? null : (
            <span
              className={cn(
                "flex shrink-0 items-center transition-opacity",
                (!props.isActive || variantAction === "unsettle") &&
                  "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
              )}
            >
              {props.project ? <ProjectFavicon project={props.project} className="size-4" /> : null}
            </span>
          )}
          {draftIndicator}
          {title}
          {!multiline
            ? null
            : arrangement === null
              ? titleLineIcons
              : arrangedLine(arrangement.lines.middle ?? [])}
          {pinIndicator}
          {hostPressureIcon}
          {multiline ? null : terminalStatusIcon}
          {multiline ? null : issueBadge}
          {isRegeneratingTitle ? (
            <span role="status" className="sr-only">
              <T>Regenerating title</T>
            </span>
          ) : null}
          {sortable?.isDragging ? (
            dragDestination
          ) : (
            <span
              className={cn(
                "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end",
                props.sweepAction !== null && "hidden",
                jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <span
                className={cn(
                  "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                  !isWoke && "group-any-hover/sidebar-row:opacity-0",
                  // Snooze and Settle are wider than the time, so they take its place instead of
                  // covering the title. Hidden, it must not take their clicks.
                  variantAction === "settle" &&
                    showSnoozeButton &&
                    !isWoke &&
                    "group-any-hover/sidebar-row:pointer-events-none group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0",
                  // The open menu takes the row's hover, so it holds the label where hover put it.
                  // A Woke label stays in the layout, or the buttons slide from under the pointer.
                  snoozeMenuOpen && !isWoke && "pointer-events-none absolute right-0 opacity-0",
                )}
              >
                {pendingSync ? (
                  <span className="text-xs">
                    <PendingSyncLabel />
                  </span>
                ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                  <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                    {/* The clock tells a wake time from an age at a glance. */}
                    <AlarmClockIcon aria-hidden className="size-3" />
                    {props.snoozeWakeLabelText}
                  </span>
                ) : (inFolder ? isWokeStatus : isWoke) ? (
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt("Dismiss Woke notification")}
                        onClick={handleAcknowledgeWokeClick}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-warning-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <AlarmClockIcon aria-hidden className="size-3" />
                        <span role="status">
                          <T context="thread status: woke from snooze">Woke</T>
                        </span>
                      </button>
                    }
                    label={<T>Dismiss Woke notification</T>}
                    side="top"
                  />
                ) : inFolder && topStatus ? (
                  // Folder rows have no status line, so the status takes the time slot.
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 text-xs font-medium",
                      topStatus.className,
                    )}
                  >
                    <TopStatusIcon icon={topStatus.icon} className="size-3" />
                    {topStatus.label}
                  </span>
                ) : hides("time") || arrangement?.timeInSlot === false ? null : (
                  <span className="text-xs">
                    <RelativeTimeLabel
                      timestamp={
                        variantAction === "unsettle"
                          ? resolveSettledThreadTimestamp(thread)
                          : resolveThreadActivityTimestamp(thread)
                      }
                    />
                  </span>
                )}
              </span>
              {variantAction === "unsnooze" ? (
                !props.snoozeSupported ? null : (
                  <button
                    type="button"
                    aria-label={gt("Wake thread now")}
                    onClick={handleUnsnoozeClick}
                    onPointerDown={handleActionPointerDown}
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                      isWoke && "group-any-hover/sidebar-row:static",
                    )}
                  >
                    <AlarmClockOffIcon className="mb-px size-3" />
                  </button>
                )
              ) : !props.settlementSupported &&
                (variantAction === "unsettle" || !showSnoozeButton) ? null : variantAction ===
                "unsettle" ? (
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt("Un-settle thread")}
                      onClick={handleUnsettleClick}
                      onPointerDown={handleActionPointerDown}
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                        isWoke && "group-any-hover/sidebar-row:static",
                      )}
                    />
                  }
                  label={<T>Un-settle thread</T>}
                  side="right"
                >
                  <Undo2Icon className="mb-px size-3.5" />
                </SharedTooltipTrigger>
              ) : (
                <span
                  className={cn(
                    "pointer-events-none absolute inset-y-0 right-0 -mr-2 flex items-stretch self-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                    (isWoke || showSnoozeButton) && "group-any-hover/sidebar-row:static",
                    showSnoozeButton && "has-[:focus-visible]:static",
                    snoozeMenuOpen && "pointer-events-auto static opacity-100",
                  )}
                >
                  {showSnoozeButton ? (
                    <SnoozeMenuButton
                      prepare={snoozePrepared}
                      open={snoozeMenuOpen}
                      onOpenChange={handleSnoozeOpenChange}
                      onSnooze={handleSnoozePreset}
                      timestampFormat={props.timestampFormat}
                      environmentId={thread.environmentId}
                    />
                  ) : null}
                  {props.settlementSupported ? (
                    <SharedTooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={gt("Settle thread")}
                          onClick={handleSettleClick}
                          onPointerDown={handleActionPointerDown}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
                        />
                      }
                      label={<T>Settle thread</T>}
                      side="right"
                    >
                      <CheckIcon className="size-3" />
                    </SharedTooltipTrigger>
                  ) : null}
                </span>
              )}
              {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
            </span>
          )}
          {props.sweepAction !== null ? dragDestination : null}
        </div>
        {multiline ? metaLine : null}
      </ThreadHoverCardTrigger>
    );
    return (
      <li
        data-thread-item={threadKey}
        data-sidebar-section={props.section}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none",
          // content-visibility clips a box to itself, and a group connector crosses the 1px gap
          // above its row, so a grouped row skips its surface instead (see the surface hint).
          !grouped && "[content-visibility:auto] [contain-intrinsic-size:auto_--spacing(9)]",
          !grouped &&
            metaLine !== null &&
            multiline &&
            "[contain-intrinsic-size:auto_--spacing(13.5)]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        {props.groupHeading}
        {props.groupCollapsed ? null : grouped ? (
          <div
            className={cn(
              "relative",
              GROUP_ROW_INSET[groupDepth],
              props.groupTint &&
                cn(
                  "isolate before:absolute before:inset-x-0 before:-top-px before:bottom-0 before:-z-10",
                  props.lastInGroup && "before:rounded-b-md",
                  projectIconTintClassName(props.groupTint),
                ),
            )}
          >
            {/* One opacity group: the rail and the branch share pixels where they meet. */}
            <span
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-x-0 -top-px bottom-0 text-sidebar-foreground",
                props.activeGroup ? "opacity-40" : "opacity-20",
              )}
            >
              {GROUP_RAIL_START.map((start, depth) =>
                groupRails & (1 << depth) ? (
                  <span
                    key={start}
                    className={cn("absolute inset-y-0 border-s border-current", start)}
                  />
                ) : null,
              )}
              {/* Meets the middle of the title line in both row heights. */}
              <span
                className={cn(
                  "absolute top-0 h-[calc(--spacing(4.5)+1px)] w-2 rounded-es border-s border-b border-current",
                  GROUP_RAIL_START[groupDepth],
                )}
              />
            </span>
            {rowTooltip}
          </div>
        ) : (
          rowTooltip
        )}
      </li>
    );
  }

  const corner = (
    <>
      {sortable?.isDragging ? (
        dragDestination
      ) : (
        <span
          className={cn(
            "group/sidebar-status-slot relative ml-auto flex h-5",
            arrangement?.timeInSlot !== false && "min-w-8",
            "shrink-0 items-stretch justify-end text-xs",
            props.sweepAction !== null && "hidden",
            jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
          )}
        >
          <span
            className={cn(
              isWokeStatus && arrangement?.statusInSlot !== false
                ? "pointer-events-auto"
                : cn(
                    "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                    // The open menu takes the row's hover, so it holds the label where hover
                    // put it. A Woke label stays in the layout, or the buttons slide from
                    // under the pointer.
                    snoozeMenuOpen && "absolute right-0 opacity-0",
                  ),
              "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
            )}
          >
            {arrangement?.statusInSlot === false
              ? null
              : (cardStatus ??
                (arrangement?.timeInSlot === false ? null : (
                  <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                )))}
          </span>
          {props.settlementSupported || showSnoozeButton || hasUnsentDraft ? (
            <span
              className={cn(
                // Mouse clicks leave Settle focused; focus-within would pin controls over
                // the status label after the pointer leaves. Use focus-visible instead.
                "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                snoozeMenuOpen && "pointer-events-auto static opacity-100",
              )}
            >
              {hasUnsentDraft ? (
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt("Discard draft")}
                      onClick={handleDiscardDraftClick}
                      className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                  label={<T>Discard draft</T>}
                  side="top"
                >
                  <XIcon className="size-3.5" />
                </SharedTooltipTrigger>
              ) : null}
              {showSnoozeButton ? (
                <SnoozeMenuButton
                  prepare={snoozePrepared}
                  open={snoozeMenuOpen}
                  onOpenChange={handleSnoozeOpenChange}
                  onSnooze={handleSnoozePreset}
                  timestampFormat={props.timestampFormat}
                  environmentId={thread.environmentId}
                />
              ) : null}
              {props.settlementSupported ? (
                <SharedTooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt("Settle thread")}
                      onClick={handleSettleClick}
                      onPointerDown={handleActionPointerDown}
                      className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                  label={<T>Settle thread</T>}
                  side="right"
                >
                  <CheckIcon className="size-3.5" />
                  <T>Settle</T>
                </SharedTooltipTrigger>
              ) : null}
            </span>
          ) : null}
          {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
        </span>
      )}
      {props.sweepAction !== null ? dragDestination : null}
    </>
  );

  const topLine = arrangement?.lines.top ?? [];
  // The pin and the host warning sit after a leading project icon, as on the stock card.
  const topLeading = topLine[0]?.id === "projectIcon" ? 1 : 0;

  return (
    <li
      data-thread-item={threadKey}
      data-sidebar-section={props.section}
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      // The hints are the rendered heights inside py-0.5. Revealing the open thread measures rows
      // that have not rendered yet, so a hint off by a pixel lands it a pixel short per row above.
      className={cn(
        "list-none py-0.5 [content-visibility:auto]",
        arrangement === null && "[contain-intrinsic-size:auto_78px]",
        arrangement === null && metaLineEmpty && "[contain-intrinsic-size:auto_60px]",
        sortable?.isDragging && "relative z-20",
      )}
      {...(arrangement === null
        ? {}
        : {
            style: {
              ...sortableStyle,
              containIntrinsicSize: `auto ${arrangement.cardHeight}`,
            },
          })}
    >
      <ThreadHoverCardTrigger
        card={detailsTooltip}
        disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={threadKey}
            data-sidebar-parent={props.navigationParent}
            aria-label={accessibility.label}
            aria-current={accessibility.current}
            data-testid="sidebar-row-card"
            aria-busy={isRegeneratingTitle || undefined}
            className={rowSurfaceClassName}
            onClick={handleClick}
            onFocusCapture={prepareSnooze}
            onPointerOverCapture={prepareSnooze}
            onPointerEnter={intentPrefetch.onPointerEnter}
            onPointerLeave={intentPrefetch.onPointerLeave}
            onPointerDown={intentPrefetch.onPointerDown}
            onDoubleClick={handleDoubleClick}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
          />
        }
      >
        {arrangement === null ? (
          <div
            className={cn(
              "relative z-10 h-[4.875rem] px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
              metaLineEmpty && "h-auto",
            )}
          >
            <div className="flex h-5 min-w-0 items-center gap-1.5">
              {draftIndicator}
              {props.project ? (
                <ProjectFavicon project={props.project} className="size-4 shrink-0" />
              ) : null}
              {/* Left of the status slot, the pin would slide when hover swaps the
                  label for the wider row controls. */}
              {pinIndicator}
              {hostPressureIcon}
              {props.projectDisplayName ? (
                <span
                  className={cn("min-w-0 flex-1 truncate font-normal text-secondary-label text-xs")}
                  dir="auto"
                >
                  {props.projectDisplayName}
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {corner}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-1.5">
              {title}
              {isRegeneratingTitle ? (
                <span role="status" className="sr-only">
                  <T>Regenerating title</T>
                </span>
              ) : null}
              {titleLineIcons}
            </div>
            {metaLine}
          </div>
        ) : (
          // Set through a class, not an inline height: without app CSS (browser tests), the
          // unstyled contents would overflow a fixed height onto the next card.
          <div
            className={cn(
              "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
              arrangement.titleGrows
                ? "min-h-(--sidebar-card-height)"
                : "h-(--sidebar-card-height)",
            )}
            style={{ "--sidebar-card-height": arrangement.cardHeight } as CSSProperties}
          >
            <div
              className={cn(
                "flex min-w-0 gap-1.5",
                arrangement.titleWraps && arrangement.titleLine === "top"
                  ? "h-10 items-start"
                  : "h-5 items-center",
              )}
            >
              {/* Clipped, so a crowded line cannot push the status slot and its hover controls out
                  of the card. */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 gap-1.5 overflow-x-clip",
                  arrangement.titleWraps && arrangement.titleLine === "top"
                    ? WRAPPED_TITLE_LINE_CLASS_NAME
                    : "items-center",
                  LINE_BADGE_ROOM_CLASS_NAME,
                )}
              >
                <span className={CARD_MARKS_CLASS_NAME}>{draftIndicator}</span>
                {arrangedLine(topLine.slice(0, topLeading))}
                <span className={CARD_MARKS_CLASS_NAME}>
                  {pinIndicator}
                  {hostPressureIcon}
                </span>
                {arrangedLine(topLine.slice(topLeading))}
              </div>
              {corner}
            </div>
            {arrangement.lines.middle === null ? null : (
              <div
                className={cn(
                  "mt-1 flex min-w-0 gap-1.5 overflow-x-clip",
                  LINE_BADGE_ROOM_CLASS_NAME,
                  arrangement.titleWraps && arrangement.titleLine === "middle"
                    ? arrangement.titleGrows
                      ? cn("min-h-5", WRAPPED_TITLE_LINE_CLASS_NAME)
                      : cn("h-10", WRAPPED_TITLE_LINE_CLASS_NAME)
                    : "h-5 items-center",
                )}
              >
                {arrangedLine(arrangement.lines.middle)}
              </div>
            )}
            {metaLine}
          </div>
        )}
      </ThreadHoverCardTrigger>
    </li>
  );
});

function latestRunDiff(
  thread: SidebarThreadSummary,
): { insertions: number; deletions: number } | null {
  void thread;
  return null;
}

const scrollHighlightedResultIntoView = (node: HTMLLIElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {
  isSettled: boolean;
  thread: SidebarThreadSummary;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  isHighlighted: boolean;
  scrollIntoView: boolean;
  isRouteActive: boolean;
  resultId: string;
  resultIndex: number;
  searchMatch: EnvironmentThreadSearchMatch | null;
  searchQuery: string;
  /** The query `searchMatch` was found for, which lags `searchQuery` while a search runs. */
  searchMatchQuery?: string;
  onHighlight: (index: number) => void;
  onSelect: (thread: SidebarThreadSummary) => void;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
}) {
  const messages = useMessages();
  const thread =
    useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ?? props.thread;
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isRouteActive,
  });
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  // Results only drag out as chat context; the row keeps its own listbox attributes.
  const { listeners: dragListeners, setNodeRef: setDragNodeRef } = useDraggable({
    id: scopedThreadKey(threadRef),
  });
  const { leaseLiveStatus, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isHighlighted || props.isRouteActive,
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const rowRef = (row: HTMLElement | null) => {
    setDragNodeRef(row);
    return leaseRowRef(row);
  };
  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : thread.modelSelection.model;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const onFileDropThreads = props.onFileDropThreads;
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
    addFiles: (files) => {
      onFileDropThreads(threadRef, files);
    },
    addFolders: () => {},
  });
  return (
    <li
      ref={props.scrollIntoView ? scrollHighlightedResultIntoView : undefined}
      role="presentation"
      className="list-none"
      {...fileDropHandlers}
    >
      <ThreadHoverCardTrigger
        card={
          <SidebarThreadTooltip
            thread={checkoutThread}
            project={props.project}
            projectDisplayName={props.projectDisplayName}
            environmentLabel={props.environmentLabel}
            environmentMachine={props.environmentMachine}
            providerEntry={providerEntry}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            showInstanceBadge={showInstanceBadge}
            modelInstanceId={modelInstanceId}
            modelLabel={modelLabel}
            branchMismatch={branchMismatch}
            terminalStatus={terminalStatus}
            terminalProcessCount={runningTerminalIds.length}
          />
        }
        render={
          <button
            ref={rowRef}
            id={props.resultId}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={props.isHighlighted}
            aria-current={accessibility.current}
            aria-describedby={`${props.resultId}-pr`}
            aria-label={accessibility.label}
            {...dragListeners}
            onMouseMove={() => props.onHighlight(props.resultIndex)}
            // Focus stays in the search box, as for Enter. A focused result would lose focus as
            // the results close, and its recovery scrolls the list away from the opened thread.
            // dnd-kit ignores a prevented press, so the drag listener runs first.
            onPointerDown={(event) => {
              dragListeners?.onPointerDown?.(event);
              event.preventDefault();
            }}
            onClick={() => props.onSelect(props.thread)}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(
                threadRef,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            className={cn(
              "group/sidebar-row group/v2-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none",
              props.isHighlighted || props.isRouteActive
                ? "bg-sidebar-row-active text-sidebar-foreground"
                : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              props.isHighlighted &&
                "forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2",
              isFileDragOver && "ring-1 ring-inset ring-primary/70",
              isFileDragOver && !props.isRouteActive && "bg-sidebar-row-hover",
            )}
          />
        }
      >
        {props.project ? (
          <ProjectFavicon
            project={props.project}
            className={cn(
              "size-4 shrink-0 transition-opacity",
              props.isSettled &&
                !props.isRouteActive &&
                !props.isHighlighted &&
                "opacity-40 grayscale group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
            )}
          />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
              className={cn(
                "min-w-0 flex-1 truncate",
                props.isSettled ? "font-normal" : "font-medium",
                isRegeneratingTitle
                  ? "relative text-muted-foreground"
                  : props.isSettled && !props.isHighlighted && !props.isRouteActive
                    ? "text-secondary-label/70 group-hover/sidebar-row:text-foreground"
                    : "text-foreground",
              )}
              dir={textDirection(thread.title)}
            >
              {thread.title}
              {isRegeneratingTitle ? (
                <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
              ) : null}
            </span>
            <span id={`${props.resultId}-pr`} className="contents">
              <ThreadSearchPullRequestNumber
                thread={thread}
                query={props.searchQuery}
                enabled={leaseLiveStatus}
                settled={props.isSettled}
              />
            </span>
            <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground/55 tabular-nums">
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            </span>
          </span>
          {props.searchMatch ? (
            <ThreadSearchMatchExcerpt
              match={{
                source: props.searchMatch.source,
                snippet: props.searchMatch.snippet,
                query: props.searchMatchQuery ?? props.searchQuery,
              }}
            />
          ) : null}
        </span>
      </ThreadHoverCardTrigger>
    </li>
  );
});
