import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowReferenceLabel,
  workflowResultLines,
  workflowRunInvolves,
  workflowRunLists,
  workflowTriggerLine,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type WorkflowRunReference,
  type WorkflowRunSubject,
  type WorkflowStep,
  WorkflowRequestError,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  Maximize2Icon,
  PanelsTopLeftIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveShortcutCommand } from "../../keybindings";
import { latinLetterKey } from "../../lib/surfaceShortcutKey";
import { cn, isMacPlatform, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { threadShortcutContext } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";
import {
  activeWorkflowPaneIndex,
  activeWorkflowPaneTab,
  closeWorkflowPaneTab,
  openWorkflowPaneTab,
  type WorkflowPaneState,
  type WorkflowPaneTab,
} from "./workflowPane.logic";
import {
  useOpenReferencePage,
  WorkflowReferenceChip,
  WorkflowReferenceMark,
  WorkflowReferencePanel,
} from "./WorkflowReferences";
import WorkflowThreadPane, {
  useOpenThreadPage,
  WorkflowThreadTabLabel,
} from "./WorkflowThreadPane";
import {
  RelativeLabel,
  WorkflowChip,
  WorkflowRunFeed,
  type WorkflowThreadTarget,
} from "./WorkflowRunFeed";
import { useWorkflowRunPhase, WORKFLOW_TONE_TEXT, WorkflowRunTrack } from "./WorkflowRunProgress";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import {
  workflowInboxLinks,
  workflowInboxNext,
  workflowInboxPausedKey,
  workflowInboxPausedRows,
  workflowInboxPrimaryLink,
  workflowInboxQueue,
  workflowInboxRows,
  workflowInboxRunList,
  workflowInboxRunRows,
  workflowInboxStep,
  type WorkflowInboxAsk,
  type WorkflowInboxFilter,
  type WorkflowInboxLinks,
  type WorkflowInboxRow,
} from "./workflowInbox.logic";

const isWorkflowRequestError = Schema.is(WorkflowRequestError);

// Unsent reasons outlive the inbox, which unmounts while its environment reconnects.
const workflowReasonsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive),
);

// Never a kind: the questions of no kind are filtered by the empty kind.
const EVERY_KIND = "*";
const QUESTION_KIND_KEY = "t3code:workflows:question-kind";
const EVERY_WORKFLOW = "";
const SKELETON_ROWS = Array.from({ length: 14 }, (_, index) => index);
const WORKFLOWS_GUIDE_URL = "https://github.com/syyisan/syy3-code/blob/HEAD/docs/user/workflows.md";

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * The keys a page scrolls by, applied to what scrolls inside `region`. The views shown there
 * scroll an element of their own, so the focused region passes the keys on. False for other keys.
 */
function scrollReading(region: HTMLElement, event: KeyboardEvent): boolean {
  const scroller = [region, ...region.querySelectorAll<HTMLElement>("*")]
    .filter(
      (element) =>
        element.scrollHeight > element.clientHeight + 1 &&
        /(auto|scroll)/.test(getComputedStyle(element).overflowY),
    )
    .reduce<HTMLElement | null>(
      (largest, element) =>
        largest === null || element.clientHeight > largest.clientHeight ? element : largest,
      null,
    );
  if (scroller === null) return false;
  const page = scroller.clientHeight * 0.9;
  const by: Record<string, number> = {
    ArrowDown: 40,
    ArrowUp: -40,
    PageDown: page,
    PageUp: -page,
    " ": event.shiftKey ? -page : page,
  };
  const delta = by[event.key];
  if (event.key === "Home") scroller.scrollTop = 0;
  else if (event.key === "End") scroller.scrollTop = scroller.scrollHeight;
  else if (delta !== undefined) scroller.scrollBy({ top: delta });
  else return false;
  return true;
}

const failureText = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as { problem?: unknown; message?: unknown };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
};

type FocusArea =
  /** The list, or nothing focused: every list key. */
  | "list"
  /** A reading region, the run's or the linked item's: its scroll keys, and moving on. */
  | "viewer"
  /** A control in the run or linked item with no use for letters: moving on, Esc back. */
  | "viewer-control"
  /** A field or letter-taking widget in the run or linked item: its keys alone. */
  | "viewer-widget"
  /** A field of the list or decision: its keys, and Esc back to the list. */
  | "field"
  /** A button, link or scroll area beside the list: moving on, Esc back to the list. */
  | "control"
  /** A widget beside the list that takes letters, such as a picker: its keys, and Esc back. */
  | "widget"
  /** Elsewhere on the Workflows page, such as its header: moving on. */
  | "page"
  | "outside";

// Widgets whose own keys include letters, by type-ahead or typing.
const LETTER_WIDGETS =
  "[role=combobox],[role=listbox],[role=menu],[role=menubar],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=grid],[role=tree],[role=treegrid],[role=slider],[role=spinbutton],[role=textbox],[role=searchbox],[role=application]";

// Where the numbers arm a choice. Not in a field or letter-taking widget, nor on a control of the
// run or linked item: those are another view's, whose own Enter must stay theirs.
const KEY_AREAS: ReadonlySet<FocusArea> = new Set<FocusArea>(["list", "viewer", "control", "page"]);

// A question that comes up on its own takes no answer until it could have been seen: a second click
// or a key typed ahead was meant for what it replaced. About the gap within a double click.
const UNREAD_MS = 400;

/** The Enter or Esc that ends an input method's conversion is not a key of the page's. */
const isComposingKey = (event: Pick<KeyboardEvent, "isComposing" | "keyCode">) =>
  event.isComposing || event.keyCode === 229;

const rowId = (key: string) => `workflow-inbox-${encodeURIComponent(key)}`;

interface Answered {
  /** The question's row as Needs you lists it, so it keeps its place there once answered. */
  readonly row: WorkflowInboxRow;
  readonly choice: string;
}

export type WorkflowsScope = "needs-you" | "all";

const RUN_STATES = [
  { value: "all", label: msg("All", { $context: "tab: every workflow run" }) },
  { value: "running", label: msg("Running", { $context: "tab: workflow runs under way" }) },
] as const;
type RunState = (typeof RUN_STATES)[number]["value"];

/** Whether `tab` in the pane beside the queue shows `reference`. */
const showsReference = (tab: WorkflowPaneTab | null, reference: WorkflowRunSubject) => {
  if (tab === null) return false;
  if ("thread" in tab) {
    const address = reference.address as { readonly threadId?: unknown } | null;
    return reference.kind === "thread" && address?.threadId === tab.thread;
  }
  return tab.kind === reference.kind && tab.key === reference.key;
};

const showsThread = (tab: WorkflowPaneTab | null, thread: WorkflowThreadTarget) =>
  tab !== null &&
  "thread" in tab &&
  tab.thread === thread.threadId &&
  tab.env === (thread.environmentId ?? undefined);

/**
 * Workflows as one workspace: a dense list to scan and filter, and the picked row beside it. A
 * row with a question open is decided right there, in either scope; one without shows its run.
 * Needs you lists the open questions and the paused runs, and moves on once a question is
 * answered; All runs lists every piece of work, with the same rows, keys and detail.
 */
export function WorkflowInbox({
  environmentId,
  scope,
  selectedRunId,
  selectedBy,
  onPickRun,
  runOpen,
  onOpenRunDetail,
  onCloseRunDetail,
  onOpenRun,
  pane,
  onPaneChange,
  onOpenReference,
  onCloseLinked,
  onOpenThread,
  onOpenDefinitions,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: WorkflowsScope;
  /** The run the address names: the list opens on it, and moves to it when it changes. */
  readonly selectedRunId: string | null;
  /** The `pick` whose `onPickRun` put that run in the address; null when a link or Back did. */
  readonly selectedBy: string | null;
  /** Names the run picked in the list in the address, or none, without a step for Back. */
  readonly onPickRun: (runId: string | null, pick: string) => void;
  /** The picked question's run shows in place of the question, with the decision below. */
  readonly runOpen: boolean;
  readonly onOpenRunDetail: (runId: string) => void;
  readonly onCloseRunDetail: () => void;
  /** Shows another run, such as the one a run was started by. */
  readonly onOpenRun: (runId: string) => void;
  /** The linked items open in place of the detail, one of them showing; none while it shows. */
  readonly pane: WorkflowPaneState;
  /** Shows or closes one of several open items. */
  readonly onPaneChange: (next: WorkflowPaneState) => void;
  /** Shows a linked issue, pull request or thread in the app's own view, in place of the detail. */
  readonly onOpenReference: (
    runId: string,
    reference: WorkflowRunSubject,
    opener: HTMLButtonElement | null,
  ) => void;
  readonly onCloseLinked: () => void;
  /** Shows an agent step's thread in place of the detail, on the environment it runs in. */
  readonly onOpenThread: (runId: string, thread: WorkflowThreadTarget) => void;
  readonly onOpenDefinitions: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const shownTab = activeWorkflowPaneTab(pane);
  const wide = useMediaQuery("md");
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const [typed, setTyped] = useState<Omit<WorkflowInboxFilter, "kind">>({
    text: "",
    sort: "oldest",
  });
  const [pickedKind, setPickedKind] = useLocalStorage(QUESTION_KIND_KEY, EVERY_KIND, Schema.String);
  const filter: WorkflowInboxFilter = {
    ...typed,
    kind: pickedKind === EVERY_KIND ? null : pickedKind,
  };
  const [runState, setRunState] = useState<RunState>("all");
  const [workflow, setWorkflow] = useState(EVERY_WORKFLOW);
  const [showSkipped, setShowSkipped] = useState(false);
  // The row itself, not its key: one closed elsewhere stays shown where it was.
  const [picked, setPicked] = useState<WorkflowInboxRow | null>(null);
  // On narrow screens the list and the detail take turns; a link to a run opens on the run.
  const [reading, setReading] = useState(selectedRunId !== null || shownTab !== null);
  // Decisions are kept by question, so a draft or an answer is the same in either scope.
  const [answered, setAnswered] = useState<ReadonlyMap<string, Answered>>(() => new Map());
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Read on demand: only the preview shows the draft, so typing re-renders it, not the list.
  const registry = useContext(RegistryContext);
  const reasonFor = (key: string) =>
    registry.get(workflowReasonsAtom(environmentId)).get(key)?.trim() ?? "";
  const setReasons = useAtomSet(workflowReasonsAtom(environmentId));
  const [armed, setArmed] = useState<{ readonly key: string; readonly choice: string } | null>(
    null,
  );
  const root = useRef<HTMLDivElement | null>(null);
  const filterInput = useRef<HTMLInputElement | null>(null);
  const reasonInput = useRef<HTMLTextAreaElement | null>(null);
  // The linked item's whole box, and its scrolling body that takes focus to be read.
  const viewerBox = useRef<HTMLDivElement | null>(null);
  const viewerScroll = useRef<HTMLDivElement | null>(null);
  const viewerFocusPending = useRef(false);
  // The run, in place of a question or as the detail of a run that asks nothing.
  const runBox = useRef<HTMLDivElement | null>(null);
  const runScroll = useRef<HTMLDivElement | null>(null);
  const runFocusPending = useRef(false);
  const runOpenedFrom = useRef<HTMLElement | null>(null);
  const refocusUnderLinked = useRef<HTMLElement | null>(null);
  const [focusLayer, setFocusLayer] = useState<"viewer" | "run" | null>(null);
  // What opened the linked item with a pointer, which focus returns to; null for the keyboard.
  const openedFrom = useRef<HTMLElement | null>(null);
  const [focusArea, setFocusArea] = useState<FocusArea>("list");
  const listbox = useRef<HTMLDivElement | null>(null);
  const list = useRef<LegendListRef | null>(null);
  // Picks made by the person, so an answer that lands later knows whether they moved on.
  const picks = useRef(0);
  // The question the person went to by hand, which keys may answer at once.
  const wentTo = useRef<string | null>(null);
  const detailSection = useRef<HTMLElement | null>(null);
  const pressedChoice = useRef(false);

  // A run the address comes to name, as from a link, shows as itself, whatever the list holds:
  // a run another invoked, or one this scope does not list. Picking a row leaves it, and puts its
  // run in the address too: that is told apart by its pick, so it does not come back as a link.
  const [named, setNamed] = useState(selectedRunId);
  const [seen, setSeen] = useState({ runId: selectedRunId, by: selectedBy });
  const [ownPicks, setOwnPicks] = useState<ReadonlyArray<string>>([]);
  if (selectedRunId !== seen.runId || selectedBy !== seen.by) {
    setSeen({ runId: selectedRunId, by: selectedBy });
    const own = selectedBy === null ? -1 : ownPicks.indexOf(selectedBy);
    // Each pick arrives once: Back to where it was made is a link like any other.
    if (own >= 0) setOwnPicks(ownPicks.slice(own + 1));
    else {
      setNamed(selectedRunId);
      if (selectedRunId !== null) setReading(true);
    }
  }
  const nameInAddress = (runId: string | null) => {
    const by = randomUUID();
    setOwnPicks((current) => [...current, by]);
    onPickRun(runId, by);
  };
  // The question on screen. The list moving on without the person, by another question opening in
  // the same work or this one closing, never puts another in its place.
  const [shownAsk, setShownAsk] = useState<WorkflowInboxAsk | null>(null);
  // Only the person changing what is listed moves the detail off a row that is no longer in it.
  const [relisted, setRelisted] = useState(false);
  const [seenScope, setSeenScope] = useState(scope);
  if (scope !== seenScope) {
    setSeenScope(scope);
    setRelisted(true);
  }
  // A run the list leaves out is read on its own: the list holds only the newest runs. Picking it
  // after a link named it keeps it, though the pick lets go of the link.
  const wanted = named ?? picked?.runId ?? null;
  const lookUp =
    wanted !== null && live.data !== null && !live.data.runs.some((run) => run.runId === wanted);
  const unlisted = useEnvironmentQuery(
    lookUp ? serverEnvironment.workflowRun({ environmentId, input: { runId: wanted } }) : null,
  );
  const snapshot =
    live.data === null ||
    (named !== null && lookUp && unlisted.data === null && unlisted.error === null)
      ? undefined
      : withWorkflowRun(live.data, unlisted.data);
  const allRuns = scope === "all";
  const groups =
    snapshot === undefined
      ? null
      : groupWorkflowRuns(
          snapshot.workflows,
          listedWorkflowRuns(snapshot.runs, true).runs,
          snapshot.questions,
        );
  const open =
    snapshot === undefined || groups === null
      ? []
      : [...workflowInboxRows(snapshot), ...workflowInboxPausedRows(groups.needsYou)];
  const openKeys = new Set(open.map((row) => row.key));
  /** A question still to decide here: open on the server and not answered in this session. */
  const askOpen = (ask: WorkflowInboxAsk | null): ask is WorkflowInboxAsk =>
    ask !== null && openKeys.has(ask.key) && !answered.has(ask.key);
  /** Whether a row still waits on a person: for its question, or as a paused run. */
  const rowWaits = (row: WorkflowInboxRow) =>
    row.ask === null ? openKeys.has(row.key) : askOpen(row.ask);
  const nodes = groups === null ? [] : allWorkflowRunNodes(groups);
  const nodeById = new Map(nodes.map((node) => [node.run.runId, node]));
  // A run another invoked is reached through the piece of work it is part of.
  const rootOf = (runId: string) => {
    let node = nodeById.get(runId);
    while (node?.run.parentRunId != null && nodeById.has(node.run.parentRunId)) {
      node = nodeById.get(node.run.parentRunId);
    }
    return node?.run.runId ?? runId;
  };
  const workflowNames = groups?.workflows ?? [];
  const section = workflowNames.find((candidate) => candidate.name === workflow) ?? null;
  // With a workflow picked, the list holds only its runs, so count only its skipped ones.
  const skipped = listedWorkflowRuns(
    (snapshot?.runs ?? []).filter((run) => section === null || run.workflow === section.name),
    false,
  ).skipped;
  const ofWorkflow = (row: WorkflowInboxRow) => {
    if (section === null) return true;
    const root = nodeById.get(rootOf(row.runId));
    return root !== undefined && workflowRunInvolves(root, section.name);
  };
  const answeredRows = [...answered.values()].map((entry) => entry.row);
  const closedElsewhere =
    !allRuns &&
    picked !== null &&
    picked.ask !== null &&
    picked.key === picked.ask.key &&
    !openKeys.has(picked.key) &&
    !answered.has(picked.key)
      ? picked
      : null;
  // A paused run resumed here stays where it was until another row is picked.
  const resumed =
    !allRuns &&
    picked !== null &&
    picked.ask === null &&
    picked.key === workflowInboxPausedKey(picked.runId) &&
    !openKeys.has(picked.key)
      ? { ...picked, run: nodeById.get(picked.runId)?.run ?? picked.run }
      : null;
  // Until it asks something: then its question's row stands for it.
  const resumedAsk =
    resumed === null
      ? null
      : (open.find((row) => row.runId === resumed.runId && askOpen(row.ask)) ?? null);
  const kept = closedElsewhere ?? (resumedAsk === null ? resumed : null);
  const queue = allRuns
    ? workflowInboxRunList(
        workflowInboxRunRows(
          snapshot?.workflows ?? [],
          (groups === null ? [] : workflowRunLists(groups)[runState]).filter(
            (node) =>
              (section === null || workflowRunInvolves(node, section.name)) &&
              (showSkipped || node.run.status !== "skipped" || node.run.runId === picked?.runId),
          ),
        ),
        filter.text,
      )
    : workflowInboxQueue(
        open.filter(ofWorkflow),
        (kept === null ? answeredRows : [...answeredRows, kept]).filter(ofWorkflow),
        filter,
      );
  const queueByKey = new Map(queue.map((row) => [row.key, row]));
  // Under Needs you the list moves over answered rows; under All runs every run is a stop.
  const stops = (key: string) => {
    const row = queueByKey.get(key);
    return allRuns || (row !== undefined && rowWaits(row));
  };
  const names = (row: WorkflowInboxRow, runId: string | null) =>
    runId !== null &&
    (row.runId === runId || row.runId === rootOf(runId) || row.ask?.question.runId === runId);
  const waiting = open.filter((row) => !answered.has(row.key)).length;
  const shownWaiting = allRuns ? 0 : queue.filter(rowWaits).length;
  const hiddenWaiting = waiting - shownWaiting;
  const namedNode = named === null ? undefined : nodeById.get(named);
  // Only once the runs have loaded can a link be said to name none of them.
  const namedMissing = named !== null && snapshot !== undefined && namedNode === undefined;
  const namedRow =
    namedNode === undefined
      ? null
      : (workflowInboxRunRows(snapshot?.workflows ?? [], [namedNode])[0] ?? null);
  /** The row of the list that stands for `row`: itself, its question, or its piece of work. */
  const listedRow = (row: WorkflowInboxRow) =>
    queueByKey.get(row.key) ??
    (row.ask === null
      ? queueByKey.get(workflowInboxPausedKey(row.runId))
      : queue.find((candidate) => candidate.ask?.key === row.ask?.key)) ??
    (allRuns ? queueByKey.get(`run:${rootOf(row.runId)}`) : undefined) ??
    null;
  // The pick follows across scopes: the same question, else the same run, else the first stop.
  const pickedRow =
    picked === null
      ? null
      : (queueByKey.get(resumedAsk?.key ?? picked.key) ??
        queue.find((row) => row.ask !== null && row.ask.key === (shownAsk ?? picked.ask)?.key) ??
        queue.find((row) => names(row, picked.runId)) ??
        null);
  const offList =
    picked === null || pickedRow !== null || relisted
      ? null
      : { ...picked, run: nodeById.get(picked.runId)?.run ?? picked.run };
  /** A whole run's row keeps the question on screen until it is answered here and gone. */
  const withShownAsk = (row: WorkflowInboxRow | null): WorkflowInboxRow | null => {
    if (row === null) return null;
    const stays =
      shownAsk !== null &&
      row.key === `run:${row.runId}` &&
      names(row, shownAsk.question.runId) &&
      (openKeys.has(shownAsk.key) || !answered.has(shownAsk.key));
    if (stays) {
      if (row.ask?.key === shownAsk.key) return row;
      return { ...row, ask: open.find(({ key }) => key === shownAsk.key)?.ask ?? shownAsk };
    }
    if (row.ask !== null) return row;
    // A paused run's row asks nothing; resumed, what it asks next is decided here all the same.
    const asks = open.find(({ ask, runId }) => runId === row.runId && askOpen(ask))?.ask ?? null;
    return asks === null ? row : { ...row, ask: asks };
  };
  // Opening the picked question's run names that run; the question stays the one picked, even
  // while a filter hides it from the list.
  const selected: WorkflowInboxRow | null = withShownAsk(
    named !== null && picked !== null && picked.runId === named
      ? (queueByKey.get(picked.key) ?? picked)
      : named !== null
        ? namedRow === null
          ? null
          : (queueByKey.get(namedRow.key) ?? namedRow)
        : (pickedRow ?? offList ?? queue.find((row) => stops(row.key)) ?? null),
  );
  /** The row the list highlights and J and K move from. */
  const current = selected === null ? null : listedRow(selected);
  const currentIndex = current === null ? -1 : queue.findIndex((row) => row.key === current.key);
  // What shows is kept as picked, so the list reordering under it, an answer closing its question
  // or a switch of scope never moves the detail to another run, including one a link opened.
  const shownRow = current ?? selected;
  if (shownRow !== null) {
    if (picked === null || picked.key !== shownRow.key) setPicked(shownRow);
    if (relisted) setRelisted(false);
  }
  const ask = selected?.ask ?? null;
  if (selected !== null && ask?.key !== shownAsk?.key) setShownAsk(ask);
  const deciding = askOpen(ask);
  // On a narrow screen the list and the detail take turns.
  const listHidden = !wide && reading && (selected !== null || namedMissing || shownTab !== null);
  const previewHidden = !wide && !listHidden;
  const onScreen = previewHidden ? null : (ask?.key ?? null);
  const [readAsk, setReadAsk] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times how long the question on screen has been there to be read
  useEffect(() => {
    if (onScreen === null) return;
    const timer = setTimeout(() => setReadAsk(onScreen), UNREAD_MS);
    return () => {
      clearTimeout(timer);
      setReadAsk(null);
    };
  }, [onScreen]);
  /** The question on screen, when it can be answered from here at all. */
  const answerable = deciding && canAnswer && !previewHidden && !pending.has(ask.key) ? ask : null;
  const askRead = answerable !== null && readAsk === answerable.key;
  /** The other questions open in the same piece of work, which All runs lists as one row. */
  const otherAsks =
    !allRuns || selected === null
      ? []
      : open.flatMap((row) =>
          row.ask !== null &&
          row.ask.key !== ask?.key &&
          !answered.has(row.ask.key) &&
          rootOf(row.runId) === rootOf(selected.runId)
            ? [row.ask]
            : [],
        );
  // The run shows as the detail of a row that asks nothing, or in place of the question.
  const runLayer = runOpen && ask !== null;
  const runShown = selected !== null && (ask === null || runOpen);
  const runNode = selected === null ? undefined : nodeById.get(selected.runId);
  const detailRunId = ask?.question.runId ?? selected?.runId ?? null;
  const detail = useEnvironmentQuery(
    detailRunId === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: detailRunId } }),
  );
  // A question asked by a run the row's run invoked: the row's own run lists items too.
  const rowDetail = useEnvironmentQuery(
    selected === null || selected.runId === detailRunId
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: selected.runId } }),
  );
  const links =
    selected === null
      ? null
      : workflowInboxLinks(selected, [
          ...(detail.data?.references ?? []),
          ...(rowDetail.data?.references ?? []),
        ]);
  // A saved link can name any item the run lists, not only those with a view of their own.
  const runReferences = [
    ...(selected?.run?.subject === undefined ? [] : [selected.run.subject]),
    ...(detail.data?.references ?? []),
    ...(rowDetail.data?.references ?? []),
  ];
  // An item belongs to the run the link names; a link that names none shows no other run's.
  const shownReference =
    shownTab === null || selectedRunId === null
      ? null
      : (runReferences.find((reference) => showsReference(shownTab, reference)) ?? null);
  const referencesError = detail.error ?? rowDetail.error ?? null;
  const referencesLoaded =
    detail.data != null && (selected?.runId === detailRunId || rowDetail.data != null);
  const kindLabels = new Map(
    (snapshot?.workflows ?? []).flatMap((workflow) =>
      (workflow.asks ?? []).map(({ kind, label }) => [kind, label] as const),
    ),
  );
  const kindLabel = (kind: string) =>
    kind === ""
      ? gt("Other", { $context: "workflow questions that have no kind" })
      : (kindLabels.get(kind) ?? kind);
  const kindCounts = new Map<string, number>();
  for (const row of open) {
    if (row.ask === null || answered.has(row.key) || !ofWorkflow(row)) continue;
    kindCounts.set(row.ask.kind, (kindCounts.get(row.ask.kind) ?? 0) + 1);
  }
  // The pick stays offered when its last question is answered, so it can be undone.
  if (filter.kind !== null && !kindCounts.has(filter.kind)) kindCounts.set(filter.kind, 0);
  // Declared kinds in their declared order, then Other; nothing to pick when none is declared.
  const kinds = [...new Set([...kindLabels.keys(), ...kindCounts.keys()])]
    .filter((kind) => kind !== "" && kindCounts.has(kind))
    .concat(kindCounts.has("") ? [""] : []);
  const pickableKinds = filter.kind === null && kinds.every((kind) => kind === "") ? [] : kinds;
  // Needs you lists questions and paused runs. A run left out is counted once whichever it is, so
  // the larger count holds both, short only of a run's second question.
  const left = live.data?.unlisted;
  const unlistedCount =
    left === undefined ? 0 : allRuns ? left.runs : Math.max(left.runs, left.questions);

  const setIn = <V,>(map: ReadonlyMap<string, V>, key: string, value: V | undefined) => {
    const next = new Map(map);
    if (value === undefined) next.delete(key);
    else next.set(key, value);
    return next;
  };

  /** Whether letters typed at `target` are its own: text entry, type-ahead, a widget's keys. */
  const takesLetters = (target: Element) => {
    if (isEditable(target)) return true;
    const widget = target.closest(LETTER_WIDGETS);
    return widget !== null && widget !== listbox.current;
  };
  /** Where focus is, which decides what the keys do and what the footer says they do. */
  const focusAreaOf = (target: EventTarget | null): FocusArea => {
    if (target === null || target === document.body) return "list";
    if (!(target instanceof Element)) return "outside";
    if (target === viewerScroll.current || target === runScroll.current) return "viewer";
    if (viewerBox.current?.contains(target) || runBox.current?.contains(target)) {
      return takesLetters(target) ? "viewer-widget" : "viewer-control";
    }
    if (target === listbox.current) return "list";
    if (root.current?.contains(target)) {
      if (isEditable(target)) return "field";
      return takesLetters(target) ? "widget" : "control";
    }
    return root.current?.closest("main")?.contains(target) && !takesLetters(target)
      ? "page"
      : "outside";
  };
  const focusList = () => listbox.current?.focus({ preventScroll: true });
  /** Back to the narrow list, which no longer shows the run the address names. */
  const leaveDetail = () => {
    setReading(false);
    setArmed(null);
    if (shownTab === null) nameInAddress(null);
  };
  // On a narrow screen the list is hidden while the detail shows: it is shown first, then focused.
  const backToList = () => {
    if (wide || !reading) return focusList();
    leaveDetail();
    refocusUnderLinked.current = listbox.current;
  };
  // A picked filter or order goes back to the list, once the picker has handed focus back to
  // its trigger; closing one without a pick leaves focus where it was.
  const filterApplied = useRef(false);
  const backToListOnceApplied = (open: boolean) => {
    if (open || !filterApplied.current) return;
    filterApplied.current = false;
    focusList();
  };
  // A view that is not mounted yet takes focus as it mounts; see `attachViewerScroll`.
  const focusViewer = () => {
    if (viewerScroll.current === null) viewerFocusPending.current = true;
    else viewerScroll.current.focus({ preventScroll: true });
  };
  const attachViewerScroll = (element: HTMLDivElement | null) => {
    viewerScroll.current = element;
    if (element !== null && viewerFocusPending.current) {
      viewerFocusPending.current = false;
      element.focus({ preventScroll: true });
    }
  };
  const attachRunScroll = (element: HTMLDivElement | null) => {
    runScroll.current = element;
    if (element !== null && runFocusPending.current) {
      runFocusPending.current = false;
      element.focus({ preventScroll: true });
    }
  };
  const focusRun = () => {
    if (runScroll.current === null) runFocusPending.current = true;
    else runScroll.current.focus({ preventScroll: true });
  };
  /** O: the run, read in the detail; for a question, shown in its place. */
  const openRunDetail = (opener: HTMLElement | null) => {
    if (selected === null) return;
    // On a narrow screen the detail takes the list's place to show it.
    setReading(true);
    picks.current += 1;
    if (ask !== null) {
      runOpenedFrom.current = opener;
      onOpenRunDetail(selected.runId);
    }
    focusRun();
  };
  const closeRun = () => {
    const opener = runOpenedFrom.current;
    runOpenedFrom.current = null;
    runFocusPending.current = false;
    const active = document.activeElement;
    if (active === document.body || runBox.current?.contains(active)) {
      // The question's header is hidden while the run shows; its button takes focus once shown.
      if (opener !== null && opener.closest("[hidden]") !== null) {
        refocusUnderLinked.current = opener;
        focusList();
      } else if (opener?.isConnected) opener.focus({ preventScroll: true });
      else focusList();
    }
    onCloseRunDetail();
  };
  /** Esc in a layer: the linked item, then the run over the question, then back to the list. */
  const closeLayerOf = (target: EventTarget | null) => {
    if (target instanceof Node && viewerBox.current?.contains(target)) closeLinked();
    else if (runLayer) closeRun();
    else backToList();
  };
  const layerScrollOf = (target: EventTarget | null) =>
    target === viewerScroll.current ? viewerScroll.current : runScroll.current;

  const closeLinked = () => {
    const opener = openedFrom.current;
    openedFrom.current = null;
    viewerFocusPending.current = false;
    // Only focus inside the closing view moves: anywhere else, it stays where the person put it.
    // Moved before the view unmounts, which would otherwise hand focus to the page header.
    const active = document.activeElement;
    if (active === document.body || viewerBox.current?.contains(active)) {
      // The run under the item is inert, and the chip that opened it hidden, until it closes;
      // either takes focus back after that render.
      if (
        opener !== null &&
        (runBox.current?.contains(opener) === true || opener.closest("[hidden]") !== null)
      ) {
        refocusUnderLinked.current = opener;
        focusList();
      } else if (opener?.isConnected) opener.focus({ preventScroll: true });
      else focusList();
    }
    onCloseLinked();
  };

  // While a linked item is open, moving on shows the next row's own.
  const follow = (row: WorkflowInboxRow | null) => {
    if (shownTab === null || row === null || row.key === current?.key) return false;
    const primary = workflowInboxPrimaryLink(row);
    if (primary === null) {
      closeLinked();
      return false;
    }
    // The opener belonged to the row being left.
    openedFrom.current = null;
    onOpenReference(row.runId, primary, null);
    return true;
  };

  // The detail is rebuilt for each row. Focus left in it would be recovered to the page header,
  // out of the list's keys: reading goes on in the next row's linked item or run where it has
  // one, and anything else returns to the list.
  const keepFocusInQueue = (next: WorkflowInboxRow | null) => {
    const active = document.activeElement;
    if (!detailSection.current?.contains(active)) return;
    if (
      viewerBox.current?.contains(active) &&
      next !== null &&
      workflowInboxPrimaryLink(next) !== null
    ) {
      viewerFocusPending.current = true;
    } else if (
      runBox.current?.contains(active) &&
      next !== null &&
      (next.ask === null || runOpen)
    ) {
      runFocusPending.current = true;
    }
    focusList();
  };

  /** Shows `row`, asking `ask`: the one way the detail moves, by hand or on from an answer. */
  const show = (row: WorkflowInboxRow | null, ask: WorkflowInboxAsk | null, byHand: boolean) => {
    if (row?.key !== current?.key) keepFocusInQueue(row);
    // Following to the row's own linked item names its run in the address already.
    if (!follow(row)) nameInAddress(row?.runId ?? null);
    setPicked(row);
    setShownAsk(ask);
    setNamed(null);
    setArmed(null);
    wentTo.current = byHand ? (ask?.key ?? null) : null;
  };
  const pick = (key: string | null) => {
    const row = queue.find((candidate) => candidate.key === key) ?? null;
    show(row, row?.ask ?? null, true);
    picks.current += 1;
    if (key !== null) setReading(true);
  };
  /** Another question of the same piece of work, in place of the one that shows. */
  const pickAsk = (other: WorkflowInboxAsk) => {
    show(current ?? selected, other, true);
    picks.current += 1;
    focusList();
  };

  // Called after an answer lands: moves on only if the person went nowhere else meanwhile and is
  // still in Needs you. Not by the row's key alone: the subscription can drop the question before
  // the answer's reply arrives.
  const advance = useStableCallback((from: WorkflowInboxAsk, picksAtAnswer: number) => {
    if (allRuns || picks.current !== picksAtAnswer) return;
    // A link followed meanwhile shows another run.
    if (
      selected !== null &&
      selected.ask?.key !== from.key &&
      selected.runId !== from.question.runId
    ) {
      return;
    }
    const next = workflowInboxNext(queue, from.key, (key) => key !== from.key && stops(key));
    const row = queue.find((candidate) => candidate.key === next) ?? null;
    show(row, row?.ask ?? null, false);
  });

  /** Asks the agent behind the question, in its thread, before deciding. */
  const openAskThread = (thread: WorkflowThreadTarget, opener: HTMLButtonElement) => {
    if (selected === null) return;
    if (showsThread(shownTab, thread)) return closeLinked();
    picks.current += 1;
    if (shownTab === null) openedFrom.current = opener;
    onOpenThread(selected.runId, thread);
    focusViewer();
  };

  /** L: the subject, or else the first linked item, in place of the detail; again, closed. */
  const toggleLinked = () => {
    if (selected === null || links === null) return;
    if (shownReference !== null) return closeLinked();
    const target = links.inApp[0];
    if (target === undefined) return;
    picks.current += 1;
    setReading(true);
    // Opened while reading the run, it goes back to the run; else to the list.
    const focused = document.activeElement;
    openedFrom.current =
      focused instanceof HTMLElement &&
      (focused === runScroll.current || runBox.current?.contains(focused) === true)
        ? focused
        : null;
    onOpenReference(selected.runId, target, null);
    focusViewer();
  };
  const openLink = (reference: WorkflowRunSubject, opener: HTMLButtonElement) => {
    if (selected === null) return;
    if (showsReference(shownTab, reference)) return closeLinked();
    picks.current += 1;
    if (shownTab === null) openedFrom.current = opener;
    onOpenReference(selected.runId, reference, opener);
    focusViewer();
  };

  /** Sends an answer. Only `decide` calls it. */
  const send = async (
    row: WorkflowInboxRow,
    question: WorkflowInboxAsk,
    choice: WorkflowQuestionChoice,
  ) => {
    const reason = reasonFor(question.key);
    if (choice.requireReason && reason === "") {
      setArmed({ key: question.key, choice: choice.value });
      reasonInput.current?.focus();
      return;
    }
    setArmed(null);
    const picksAtAnswer = picks.current;
    setErrors((current) => setIn(current, question.key, undefined));
    setPending((current) => setIn(current, question.key, choice.value));
    const result = await answer({
      environmentId,
      input: {
        runId: question.question.runId,
        name: question.question.name,
        choice: choice.value,
        ...(reason === "" ? {} : { reason }),
      },
    });
    setPending((current) => setIn(current, question.key, undefined));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setErrors((current) => setIn(current, question.key, failureText(result)));
      return;
    }
    // Kept as Needs you lists it, whichever scope it was answered in.
    const listed = open.find((candidate) => candidate.key === question.key) ?? row;
    setAnswered((current) => setIn(current, question.key, { row: listed, choice: choice.value }));
    setReasons((current) => setIn(current, question.key, undefined));
    // Needs you is worked through, so it moves on; All runs stays on the run, which goes on.
    if (!allRuns) advance(question, picksAtAnswer);
  };
  /**
   * The one way a question is answered, by a click, by Enter on an armed choice, or from the
   * reason field: only the question on screen, and only when it is the one `aimed` at. A click is
   * aimed at what was there to be read; a choice stays armed for the question it was armed on.
   */
  const decide = (aimed: string, value: string, by: "click" | "armed") => {
    if (selected === null || answerable === null || answerable.key !== aimed) return;
    if (by === "click" ? !askRead : armed?.key !== aimed) return;
    const choice = answerable.view.choices.find((candidate) => candidate.value === value);
    if (choice !== undefined) void send(selected, answerable, choice);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKey(event) || isCommandPaletteOpen()) return;
    const area = focusAreaOf(event.target);
    if (event.metaKey || event.ctrlKey || event.altKey) {
      // The reason field's own way to send the choice it is armed with.
      if (
        event.key === "Enter" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.target === reasonInput.current &&
        armed !== null
      ) {
        event.preventDefault();
        if (!event.repeat) decide(armed.key, armed.choice, "armed");
      }
      return;
    }
    // A dialog keeps its keys. Not "any dialog on the page": the pull request view keeps a
    // non-modal composer popup mounted, and modals hold focus, so the target says enough.
    if (
      event.target instanceof Element &&
      event.target.closest("[role=dialog],[role=alertdialog]") !== null
    ) {
      return;
    }
    const escape = event.key === "Escape";
    // A configured shortcut on this key keeps it: only the typed character counts then.
    const bound =
      resolveShortcutCommand(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
        readContext: () => threadShortcutContext(null),
      }) !== null;
    const key = bound ? event.key : latinLetterKey(event);
    // J, K and L move from anywhere they mean nothing else, and the numbers arm from the areas
    // in KEY_AREAS. A number only arms a choice and Enter sends it, so a stray key never answers.
    // A focused button's own Enter must not answer too, so arming from one hands focus to the
    // list, where the Enter that follows confirms.
    const arm = (toList: boolean) => {
      if (!/^[1-9]$/.test(event.key) || !deciding || !canAnswer) return false;
      const choice = ask.view.choices[Number(event.key) - 1];
      if (choice === undefined || pending.has(ask.key)) return false;
      event.preventDefault();
      // Not a choice yet: the narrow list hides the question, so the number only shows it.
      if (previewHidden) {
        setReading(true);
        return true;
      }
      if (event.repeat || (!askRead && wentTo.current !== ask.key)) return true;
      setArmed({ key: ask.key, choice: choice.value });
      if (choice.requireReason && reasonFor(ask.key) === "") {
        reasonInput.current?.focus();
      } else if (toList) {
        focusList();
        // Narrow, the list is hidden while the detail shows: leaving the button is what counts.
        if (document.activeElement === event.target && event.target instanceof HTMLElement) {
          event.target.blur();
        }
      }
      return true;
    };
    const confirm = () => {
      if (armed === null || armed.key !== ask?.key) return;
      event.preventDefault();
      if (!event.repeat) decide(armed.key, armed.choice, "armed");
    };
    const navigate = () => {
      if (key === "j" || key === "k") {
        event.preventDefault();
        pick(workflowInboxStep(queue, current?.key ?? null, key === "j" ? 1 : -1, stops));
        return true;
      }
      if (key === "l" && links !== null && links.inApp.length > 0) {
        event.preventDefault();
        toggleLinked();
        return true;
      }
      return false;
    };
    switch (area) {
      case "outside":
      case "viewer-widget":
        return;
      case "page":
        if (!arm(true)) navigate();
        return;
      // The run's and linked item's own controls keep their keys; letters they have no use for
      // move on.
      case "viewer-control":
        if (escape) {
          event.preventDefault();
          closeLayerOf(event.target);
        } else navigate();
        return;
      // A field or letter-taking picker of the list's own keeps its keys; Esc goes back to the list.
      case "field":
      case "widget":
        if (escape) {
          event.preventDefault();
          backToList();
        }
        return;
      case "control":
        if (escape) {
          event.preventDefault();
          backToList();
        } else if (!arm(true)) navigate();
        return;
      // Reading the run or linked item: arrows and Page keys scroll it; J and K still move on.
      case "viewer": {
        const scroll = layerScrollOf(event.target);
        if (scroll !== null && scrollReading(scroll, event)) {
          event.preventDefault();
        } else if (escape) {
          event.preventDefault();
          closeLayerOf(event.target);
        } else if (event.key === "Enter") confirm();
        else if (!arm(false)) navigate();
        return;
      }
      case "list":
        break;
    }
    const move = (step: 1 | -1) => {
      event.preventDefault();
      pick(workflowInboxStep(queue, current?.key ?? null, step, stops));
    };
    switch (key) {
      case "j":
      case "ArrowDown":
        return move(1);
      case "k":
      case "ArrowUp":
        return move(-1);
      // The detail is no Tab stop of its own: the list's Page keys scroll it.
      case "PageDown":
      case "PageUp":
        if (detailSection.current !== null && scrollReading(detailSection.current, event)) {
          event.preventDefault();
        }
        return;
      case "/":
        event.preventDefault();
        filterInput.current?.focus();
        return;
      case "Escape":
        if (armed !== null) {
          event.preventDefault();
          setArmed(null);
        } else if (shownTab !== null) {
          event.preventDefault();
          closeLinked();
        } else if (runLayer) {
          event.preventDefault();
          closeRun();
        }
        return;
      case "l":
        if (links === null || links.inApp.length === 0) return;
        event.preventDefault();
        toggleLinked();
        return;
      case "r":
        if (answerable === null) return;
        event.preventDefault();
        reasonInput.current?.focus();
        return;
      case "o":
        if (selected === null) return;
        event.preventDefault();
        if (runLayer) closeRun();
        else openRunDetail(null);
        return;
      case "Enter":
        return confirm();
    }
    arm(false);
  });
  const onFocusMoved = useEffectEvent(() => {
    const focused = document.activeElement;
    setFocusArea(focusAreaOf(focused));
    // The scroll region takes focus as it mounts, before its box's ref is set.
    setFocusLayer(
      focused === viewerScroll.current || viewerBox.current?.contains(focused)
        ? "viewer"
        : focused === runScroll.current || runBox.current?.contains(focused)
          ? "run"
          : null,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document keys and focus for the list's shortcuts and their hints
  useEffect(() => {
    // Focus that leaves for another element is told by that element's focusin.
    const later = (event: FocusEvent) => {
      if (event.relatedTarget === null) queueMicrotask(onFocusMoved);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusMoved);
    document.addEventListener("focusout", later);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusMoved);
      document.removeEventListener("focusout", later);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns DOM focus to what opened a layer once the layer has closed and that element is no longer inert or hidden
  useEffect(() => {
    const target = refocusUnderLinked.current;
    if (target === null || target.closest("[inert],[hidden]") !== null) return;
    refocusUnderLinked.current = null;
    if (target.isConnected) target.focus({ preventScroll: true });
  });
  // Before LegendList loads, a scroll can move the rendered rows without moving the DOM scroller.
  const listLoaded = useRef(false);
  const scrolledTo = useRef<string | null>(null);
  const scrollToPick = () => {
    const key = current?.key ?? null;
    // Hidden, the list has no size to scroll in: it scrolls once it shows again.
    if (!listLoaded.current || key === scrolledTo.current || list.current === null || listHidden) {
      return;
    }
    scrolledTo.current = key;
    if (currentIndex >= 0) {
      void list.current.scrollIndexIntoView({ index: currentIndex, animated: false });
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the DOM scroller only when the picked row changes
  useEffect(scrollToPick);
  const handleListLoad = () => {
    listLoaded.current = true;
    scrollToPick();
  };
  // The list is where the keys work, so it takes focus when it appears and nothing else has it.
  // Once per list: a ref is called again on rerenders, some while focus is in passage.
  const claimedListbox = useRef<HTMLDivElement | null>(null);
  const attachListbox = (element: HTMLDivElement | null) => {
    listbox.current = element;
    if (element === null || claimedListbox.current === element) return;
    claimedListbox.current = element;
    listLoaded.current = false;
    scrolledTo.current = null;
    const active = document.activeElement;
    const idle =
      active === document.body ||
      (active instanceof Element &&
        element.closest("main")?.contains(active) === true &&
        !takesLetters(active));
    if (idle) element.focus({ preventScroll: true });
  };

  if (live.error) {
    return <WorkflowsEmpty title={gt("Could not load workflow runs")} description={live.error} />;
  }
  // A broken file is said even where nothing has run, or its workflows would just seem missing.
  const problemAlert =
    snapshot?.definition?.problem == null ? null : (
      <div
        role="alert"
        className="flex shrink-0 items-center gap-3 border-b bg-destructive/4 px-4 py-2 text-xs"
      >
        <span className="min-w-0 flex-1 text-muted-foreground">
          <T>
            <span className="font-medium text-destructive-foreground">
              A workflow file has a problem.
            </span>{" "}
            The last version that did keeps running.
          </T>
        </span>
        <Button size="xs" variant="outline" onClick={onOpenDefinitions}>
          <T>Open the file</T>
        </Button>
      </div>
    );
  // Only the server's answer says there is no such run; a dropped connection says why.
  const lookupFailed = unlisted.error !== null && !isWorkflowRequestError(unlisted.failure);
  const runProblem = namedMissing
    ? lookupFailed
      ? unlisted.error
      : gt("This run is not here")
    : selectedRunId === null
      ? gt("This link does not say which run this is from.")
      : null;
  // Why the linked item cannot show, once that is known; null while it loads or when it shows.
  const viewerProblem =
    shownReference !== null
      ? null
      : runProblem !== null
        ? runProblem
        : referencesError !== null
          ? String(referencesError)
          : referencesLoaded
            ? gt("This run no longer lists it.")
            : null;
  const viewer =
    shownTab === null ? null : (
      <LinkedViewer
        environmentId={environmentId}
        tab={shownTab}
        pane={pane}
        references={runReferences}
        onPaneChange={onPaneChange}
        reference={shownReference}
        problem={viewerProblem}
        runProblem={runProblem}
        boxRef={viewerBox}
        scrollRef={attachViewerScroll}
        backTo={runShown ? "run" : "question"}
        onBack={closeLinked}
      />
    );
  const leaveNamed = () => {
    setNamed(null);
    setReading(false);
    nameInAddress(null);
  };
  const notHere = (
    <WorkflowsEmpty
      title={gt("This run is not here")}
      description={
        !lookupFailed ? (
          <T>
            This environment has no run with that link.{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={leaveNamed}
            >
              Back to the runs
            </button>
          </T>
        ) : (
          <>
            {unlisted.error}{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={leaveNamed}
            >
              <T>Back to the list</T>
            </button>
          </>
        )
      }
    />
  );
  if (snapshot !== undefined && snapshot.runs.length === 0 && snapshot.workflows.length === 0) {
    // A link to an item or a run still shows, saying why it cannot, rather than vanishing.
    if (viewer !== null) {
      return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{viewer}</div>;
    }
    if (namedMissing) return notHere;
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {problemAlert}
        <WorkflowsEmpty
          title={gt("No workflow runs yet")}
          description={
            <T>
              A workflow ties agents, code, schedules and questions to you into one run that
              survives restarts. Write one under{" "}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-foreground"
                onClick={onOpenDefinitions}
              >
                Definitions
              </button>
              , or ask an agent to.{" "}
              <a
                href={WORKFLOWS_GUIDE_URL}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                Read the guide
              </a>
            </T>
          }
        />
      </div>
    );
  }

  const linkActions = (
    <LinkActions hasInApp={(links?.inApp.length ?? 0) > 0} external={links?.external ?? []} />
  );
  // With `decides`, the question is decided below the run, so the feed's way to it closes the run.
  const runFeed = (node: WorkflowRunNode, context: ReactNode, decides = false) => (
    <WorkflowRunFeed
      key={node.run.runId}
      environmentId={environmentId}
      node={node}
      parent={nodeById.get(node.run.parentRunId ?? "")?.run ?? null}
      shownTab={shownTab}
      embedded
      onSelect={(runId) => {
        if (runId !== null) onOpenRun(runId);
      }}
      onOpenThread={(thread) => onOpenThread(node.run.runId, thread)}
      onOpenReference={(reference, opener) => openLink(reference, opener)}
      {...(decides ? { onDecide: closeRun } : {})}
      context={context}
      referencesAfter={linkActions}
    />
  );
  const loadingRun = (
    <p className="p-4 text-xs text-muted-foreground" role="status">
      <T>Loading the run…</T>
    </p>
  );

  return (
    <div
      ref={root}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      // A choice can give way to other content on the first press of a double click, and the
      // second would then select a whole block of it.
      onMouseDown={(event) => {
        if (event.detail > 1) {
          if (pressedChoice.current) event.preventDefault();
          return;
        }
        pressedChoice.current =
          (event.target as Element).closest("[data-workflow-choice]") !== null;
      }}
    >
      {problemAlert}
      <div className="flex min-h-0 min-w-0 flex-1">
        <section
          aria-label={allRuns ? gt("Workflow runs") : gt("Questions waiting on you")}
          // An attribute, not a class: focus returns to the list once it is no longer hidden.
          hidden={listHidden}
          className="@container/inbox flex min-h-0 w-full flex-col border-e md:w-[42%] md:max-w-[620px] md:min-w-[340px]"
        >
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5">
            <div className="relative min-w-36 flex-1">
              <Input
                ref={filterInput}
                size="sm"
                type="search"
                value={filter.text}
                placeholder={gt("Filter")}
                aria-label={allRuns ? gt("Filter runs") : gt("Filter questions")}
                onChange={(event) => {
                  setRelisted(true);
                  setTyped({ ...typed, text: event.currentTarget.value });
                }}
                onKeyDown={(event) => {
                  if (isComposingKey(event.nativeEvent)) return;
                  if (event.key === "Enter" || event.key === "ArrowDown") {
                    event.preventDefault();
                    focusList();
                  }
                }}
              />
              {filter.text === "" ? (
                <Kbd className="absolute top-1/2 right-1.5 -translate-y-1/2">/</Kbd>
              ) : null}
            </div>
            {workflowNames.length > 1 ? (
              <Select
                value={workflow}
                onOpenChangeComplete={backToListOnceApplied}
                onValueChange={(value) => {
                  filterApplied.current = true;
                  setRelisted(true);
                  setWorkflow(value ?? EVERY_WORKFLOW);
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto"
                  aria-label={gt("Workflow", { $context: "picker that filters runs by workflow" })}
                >
                  <SelectValue>{section === null ? gt("All workflows") : section.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={EVERY_WORKFLOW}>
                    <T>All workflows</T>
                  </SelectItem>
                  {workflowNames.map((candidate) => (
                    <SelectItem key={candidate.name} value={candidate.name}>
                      <span className="flex items-center gap-2">
                        <WorkflowChip name={candidate.name} />
                        {candidate.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {allRuns ? (
              <Select
                value={runState}
                onOpenChangeComplete={backToListOnceApplied}
                onValueChange={(value) => {
                  filterApplied.current = true;
                  setRelisted(true);
                  setRunState(value ?? "all");
                }}
              >
                <SelectTrigger size="sm" className="w-auto" aria-label={gt("Which runs")}>
                  <SelectValue>
                    {RUN_STATES.filter(({ value }) => value === runState).map(({ label }) =>
                      m(label),
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {RUN_STATES.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {m(label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              <>
                {pickableKinds.length === 0 ? null : (
                  <Select
                    value={filter.kind ?? EVERY_KIND}
                    onOpenChangeComplete={backToListOnceApplied}
                    onValueChange={(value) => {
                      filterApplied.current = true;
                      setRelisted(true);
                      setPickedKind(value ?? EVERY_KIND);
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-auto"
                      aria-label={gt("Kind of question", {
                        $context:
                          "picker that filters workflow runs by the kind of question they ask",
                      })}
                    >
                      <SelectValue>
                        {filter.kind === null
                          ? gt("All kinds")
                          : `${kindLabel(filter.kind)} ${kindCounts.get(filter.kind) ?? 0}`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={EVERY_KIND}>
                        <T>All kinds</T>
                      </SelectItem>
                      {pickableKinds.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          <span className="flex w-full items-center gap-3">
                            <span className="min-w-0 flex-1 truncate">{kindLabel(kind)}</span>
                            <span className="text-muted-foreground tabular-nums">
                              {kindCounts.get(kind)}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
                <Select
                  value={filter.sort}
                  onOpenChangeComplete={backToListOnceApplied}
                  onValueChange={(value) => {
                    filterApplied.current = true;
                    setTyped({ ...typed, sort: value === "newest" ? "newest" : "oldest" });
                  }}
                >
                  <SelectTrigger size="sm" className="w-auto" aria-label={gt("Order")}>
                    <SelectValue>
                      {filter.sort === "oldest" ? gt("Oldest first") : gt("Newest first")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="oldest">
                      <T>Oldest first</T>
                    </SelectItem>
                    <SelectItem value="newest">
                      <T>Newest first</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </>
            )}
            {section === null ? null : (
              <p className="w-full px-1 text-xs text-muted-foreground">
                {workflowTriggerLine(section, m)}
              </p>
            )}
          </div>
          {/* A pane scrolled by the keys of what is in it: its own focus ring would only outline
              the whole pane, clipped at its edges. */}
          {snapshot === undefined ? (
            <div role="status" aria-label={gt("Loading workflow runs")} className="flex-1 py-1">
              {SKELETON_ROWS.map((index) => (
                <div key={index} className="flex h-8 items-center gap-2 px-3">
                  <span className="size-3.5 rounded-full bg-muted" />
                  <span
                    className="h-2.5 rounded bg-muted"
                    style={{ width: `${40 + ((index * 17) % 45)}%` }}
                  />
                </div>
              ))}
            </div>
          ) : queue.length === 0 ? (
            <p className="flex-1 px-3 py-8 text-center text-xs text-muted-foreground">
              {section?.neverRan
                ? gt("Has not run yet.")
                : allRuns
                  ? runState === "running" && filter.text === ""
                    ? gt("Nothing is running.")
                    : gt("No run matches the filter.")
                  : open.length === 0
                    ? gt("Nothing waits on you.")
                    : gt("No question matches the filter.")}
            </p>
          ) : (
            <div
              ref={attachListbox}
              // Where the page puts focus back when what had it goes away, such as a choice
              // button disabled while its answer is sent; else it lands in the page header.
              data-workspace-focus-default
              role="listbox"
              tabIndex={0}
              aria-label={allRuns ? gt("Runs") : gt("Questions")}
              aria-activedescendant={current === null ? undefined : rowId(current.key)}
              className="group/list flex min-h-0 flex-1 flex-col outline-none"
            >
              <InboxList
                listRef={list}
                rows={queue}
                pinnedIndex={currentIndex}
                onLoad={handleListLoad}
                renderRow={(row, index, nowMs) => {
                  const askKey = row.ask?.key ?? "";
                  return (
                    <InboxRowItem
                      row={row}
                      index={index}
                      count={queue.length}
                      nowMs={nowMs}
                      node={nodeById.get(row.runId) ?? null}
                      kindLabel={kindLabel(row.ask?.kind ?? "")}
                      asks={askOpen(row.ask)}
                      current={row.key === current?.key}
                      answered={
                        answered.get(askKey)?.choice ??
                        (row.key === closedElsewhere?.key ? gt("Closed elsewhere") : null)
                      }
                      pending={pending.get(askKey) ?? null}
                      failed={errors.has(askKey)}
                      workflowName={section === null ? (row.run?.workflow ?? null) : null}
                      onPick={() => pick(row.key)}
                    />
                  );
                }}
              />
            </div>
          )}
          <footer className="flex shrink-0 items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate tabular-nums">
              {allRuns
                ? `${gt("{count, plural, one {{count} run} other {{count} runs}}", { count: queue.length })} · ${gt("{count} waiting on you", { count: waiting })}`
                : gt("{count} waiting", { count: shownWaiting })}
              {answered.size === 0
                ? null
                : ` · ${gt("{count} answered", { count: answered.size })}`}
              {unlistedCount === 0
                ? null
                : ` · ${gt("{count, plural, one {{count} older not listed} other {{count} older not listed}}", { count: unlistedCount, $context: "workflow runs or questions waiting on the user that the list leaves out" })}`}
            </span>
            {allRuns && runState === "all" && skipped > 0 ? (
              <Button size="xs" variant="ghost" onClick={() => setShowSkipped(!showSkipped)}>
                {showSkipped ? gt("Hide skipped") : gt("Show {count} skipped", { count: skipped })}
              </Button>
            ) : null}
          </footer>
        </section>
        <section
          ref={detailSection}
          aria-label={allRuns ? gt("The picked run") : gt("The picked question")}
          className={cn("min-h-0 min-w-0 flex-1 flex-col", previewHidden ? "hidden" : "flex")}
        >
          {snapshot === undefined ? (
            <div className="flex-1" />
          ) : viewer !== null && (namedMissing || selected === null) ? (
            // The linked item says why it cannot show, whatever the run or list shows.
            <div className="relative flex min-h-0 flex-1 flex-col">{viewer}</div>
          ) : namedMissing ? (
            notHere
          ) : selected === null ? (
            allRuns ? (
              <div className="flex-1" />
            ) : (
              <QueueClear
                answered={answered.size}
                hiddenWaiting={hiddenWaiting}
                onShowAll={() => {
                  setRelisted(true);
                  setTyped({ ...typed, text: "" });
                  setPickedKind(EVERY_KIND);
                  setWorkflow(EVERY_WORKFLOW);
                }}
              />
            )
          ) : ask === null ? (
            // A run that asks nothing: its run is the detail, under any linked item.
            <div className="relative flex min-h-0 flex-1 flex-col">
              <RunLayer boxRef={runBox} scrollRef={attachRunScroll} covered={shownTab !== null}>
                {runNode === undefined
                  ? loadingRun
                  : runFeed(
                      runNode,
                      wide ? null : (
                        <Button
                          size="compact"
                          variant="ghost"
                          className="-ms-2.5 mb-2"
                          onClick={leaveDetail}
                        >
                          <ArrowLeftIcon aria-hidden />
                          <T>Back to the list</T>
                        </Button>
                      ),
                    )}
              </RunLayer>
              {viewer}
            </div>
          ) : (
            <InboxPreview
              key={ask.key}
              row={selected}
              ask={ask}
              kindLabel={kindLabel(ask.kind)}
              answered={answered.get(ask.key)?.choice ?? null}
              closedElsewhere={
                !openKeys.has(ask.key) && !answered.has(ask.key) && !pending.has(ask.key)
              }
              unread={!askRead}
              others={otherAsks}
              onPickOther={pickAsk}
              pending={pending.get(ask.key) ?? null}
              error={errors.get(ask.key) ?? null}
              armed={armed?.key === ask.key ? armed.choice : null}
              canAnswer={canAnswer}
              environmentId={environmentId}
              reasonRef={reasonInput}
              steps={detail.data?.steps ?? []}
              stepsError={detail.data == null ? (detail.error ?? null) : null}
              links={links ?? { inApp: [], external: [] }}
              isShown={(reference) => showsReference(shownTab, reference)}
              onOpenLink={openLink}
              askThreadShown={
                ask.question.thread !== null && showsThread(shownTab, ask.question.thread)
              }
              onOpenAskThread={openAskThread}
              keysHere={KEY_AREAS.has(focusArea)}
              viewer={viewer}
              narrow={!wide}
              onBack={leaveDetail}
              onReason={(value) =>
                setReasons((current) => setIn(current, ask.key, value === "" ? undefined : value))
              }
              onArm={(choice) => setArmed(choice === null ? null : { key: ask.key, choice })}
              onSubmit={(choice) => decide(ask.key, choice.value, "click")}
              onOpenRun={(opener) => (runLayer ? closeRun() : openRunDetail(opener))}
              runOpen={runLayer}
              runDetail={
                !runLayer ? null : (
                  <RunLayer boxRef={runBox} scrollRef={attachRunScroll} covered={shownTab !== null}>
                    {runNode === undefined
                      ? loadingRun
                      : runFeed(
                          runNode,
                          <RunContext
                            ask={ask}
                            kindLabel={kindLabel(ask.kind)}
                            runTitle={runNode.run.title}
                            onBack={closeRun}
                          />,
                          true,
                        )}
                  </RunLayer>
                )
              }
            />
          )}
        </section>
      </div>
      {wide ? (
        <ShortcutLegend
          area={focusArea}
          back={focusLayer === "viewer" && runShown ? "run" : runLayer ? "decision" : "list"}
          deciding={deciding && canAnswer}
          hasLinks={(links?.inApp.length ?? 0) > 0}
        />
      ) : null}
    </div>
  );
}

function ItemGlyph({ item }: { readonly item: WorkflowInboxRow["item"] }) {
  const Icon =
    item === "pr" ? PullRequestGlyph.pullRequest : item === "issue" ? CircleDotIcon : WorkflowIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

/**
 * The rows, of which only those in view are mounted. One clock for the list: as the minute turns,
 * only the rows in view say their ages again.
 */
function InboxList({
  listRef,
  rows,
  pinnedIndex,
  onLoad,
  renderRow,
}: {
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly rows: ReadonlyArray<WorkflowInboxRow>;
  /** Kept mounted while scrolled away, so `aria-activedescendant` always names a row. */
  readonly pinnedIndex: number;
  readonly onLoad: () => void;
  /** Rows in view render again whenever this changes, so it closes over all they read. */
  readonly renderRow: (row: WorkflowInboxRow, index: number, nowMs: number) => ReactNode;
}) {
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  return (
    <LegendList<WorkflowInboxRow>
      ref={listRef}
      data={rows}
      keyExtractor={(row) => row.key}
      renderItem={({ item, index }) => renderRow(item, index, nowMs)}
      extraData={{ renderRow, nowMs }}
      {...(pinnedIndex >= 0 ? { alwaysRender: { indices: [pinnedIndex] } } : {})}
      onLoad={onLoad}
      // The listbox around it is the Tab stop; Chromium would make this scroller one too. A click
      // on a row still focuses the scroller, so focus moves on to the listbox, where the keys work.
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        event.currentTarget.closest<HTMLElement>("[role=listbox]")?.focus({ preventScroll: true });
      }}
      // Measured, not fixed: the row is 2rem, which the interface font size setting scales.
      estimatedItemSize={32}
      // Legend counts style padding (not class padding) in its size and row positions.
      style={{ paddingTop: 4, paddingBottom: 4 }}
      className="min-h-0 flex-1 overflow-x-hidden overscroll-y-contain"
    />
  );
}

/**
 * One row, the same in either scope: what it is, its title, its run's progress, where it stands
 * and since when. A row with a question open says the question's kind, in the colour of waiting.
 */
function InboxRowItem({
  row,
  index,
  count,
  nowMs,
  node,
  kindLabel,
  asks,
  current,
  answered,
  pending,
  failed,
  workflowName,
  onPick,
}: {
  readonly row: WorkflowInboxRow;
  readonly index: number;
  readonly count: number;
  readonly nowMs: number;
  readonly node: WorkflowRunNode | null;
  readonly kindLabel: string;
  /** A question is open on it, to decide here. */
  readonly asks: boolean;
  readonly current: boolean;
  readonly answered: string | null;
  readonly pending: string | null;
  readonly failed: boolean;
  /** Which workflow it is of, shown where there is room; null while only one is listed. */
  readonly workflowName: string | null;
  readonly onPick: () => void;
}) {
  const title = row.run?.title ?? row.ask?.view.title ?? row.runId;
  return (
    <div
      id={rowId(row.key)}
      role="option"
      aria-selected={current}
      // Only the rows in view are in the page, so each says where it is in the whole list.
      aria-posinset={index + 1}
      aria-setsize={count}
      data-inbox-row={row.key}
      className={cn(
        "group flex h-8 cursor-pointer items-center gap-2 border-l-2 pr-3 pl-2.5 text-sm",
        current
          ? "border-l-primary bg-accent group-focus-visible/list:ring-1 group-focus-visible/list:ring-ring group-focus-visible/list:ring-inset forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "border-l-transparent hover:bg-accent/50",
        answered !== null && "text-muted-foreground",
      )}
      onClick={onPick}
    >
      {answered !== null ? (
        <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
      ) : pending !== null ? (
        <Spinner className="size-3.5 shrink-0" />
      ) : (
        <ItemGlyph item={row.item} />
      )}
      <span
        dir="auto"
        className={cn("min-w-0 flex-1 truncate", answered !== null && "line-through")}
      >
        {title}
      </span>
      {workflowName === null ? null : (
        <span
          dir="auto"
          className="hidden max-w-28 shrink-0 truncate text-xs text-muted-foreground @xl/inbox:block"
        >
          {workflowName}
        </span>
      )}
      {node === null ? null : <WorkflowRunTrack node={node} className="hidden sm:flex" />}
      {answered !== null || pending !== null || asks || node === null ? (
        <>
          <span
            dir="auto"
            className={cn(
              "w-28 shrink-0 truncate text-xs",
              failed
                ? "text-destructive-foreground"
                : asks && pending === null
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
            )}
          >
            {answered ?? pending ?? kindLabel}
          </span>
          <RowAge value={row.ask?.question.askedAt ?? row.run?.updatedAt ?? null} nowMs={nowMs} />
        </>
      ) : (
        <RunPhase node={node} nowMs={nowMs} />
      )}
    </div>
  );
}

function RunPhase({ node, nowMs }: { readonly node: WorkflowRunNode; readonly nowMs: number }) {
  const phase = useWorkflowRunPhase(node, nowMs);
  return (
    <>
      <span className={cn("w-28 shrink-0 truncate text-xs", WORKFLOW_TONE_TEXT[phase.tone])}>
        {phase.text}
      </span>
      <RowAge value={phase.since} nowMs={nowMs} />
    </>
  );
}

function RowAge({ value, nowMs }: { readonly value: string | null; readonly nowMs: number }) {
  return (
    <span
      data-row-age
      className="w-16 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {value === null ? null : formatRelativeTimeLabel(value, nowMs)}
    </span>
  );
}

function InboxPreview({
  row,
  ask,
  kindLabel,
  answered,
  closedElsewhere,
  pending,
  error,
  armed,
  canAnswer,
  environmentId,
  reasonRef,
  steps,
  stepsError,
  unread,
  others,
  onPickOther,
  links,
  isShown,
  onOpenLink,
  askThreadShown,
  onOpenAskThread,
  keysHere,
  viewer,
  narrow,
  onBack,
  onReason,
  onArm,
  onSubmit,
  onOpenRun,
  runOpen,
  runDetail,
}: {
  readonly row: WorkflowInboxRow;
  readonly ask: WorkflowInboxAsk;
  readonly kindLabel: string;
  readonly answered: string | null;
  readonly closedElsewhere: boolean;
  readonly pending: string | null;
  readonly error: string | null;
  readonly armed: string | null;
  readonly canAnswer: boolean;
  readonly environmentId: EnvironmentId;
  readonly reasonRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly steps: ReadonlyArray<WorkflowStep>;
  /** Why the steps are missing, when they could not be read. */
  readonly stepsError: string | null;
  /** The question came up too recently to have been read, so its choices take no click yet. */
  readonly unread: boolean;
  /** What else waits in the same piece of work. */
  readonly others: ReadonlyArray<WorkflowInboxAsk>;
  readonly onPickOther: (ask: WorkflowInboxAsk) => void;
  readonly links: WorkflowInboxLinks;
  readonly isShown: (reference: WorkflowRunSubject) => boolean;
  readonly onOpenLink: (reference: WorkflowRunSubject, opener: HTMLButtonElement) => void;
  /** The thread of the agent that asks shows now. */
  readonly askThreadShown: boolean;
  readonly onOpenAskThread: (thread: WorkflowThreadTarget, opener: HTMLButtonElement) => void;
  /** Focus is where the queue's keys work, so the decision hint can offer them. */
  readonly keysHere: boolean;
  /** The linked item's own view, shown over the question; the decision below stays. */
  readonly viewer: ReactNode;
  readonly narrow: boolean;
  readonly onBack: () => void;
  readonly onReason: (value: string) => void;
  readonly onArm: (choice: string | null) => void;
  readonly onSubmit: (choice: WorkflowQuestionChoice) => void;
  readonly onOpenRun: (opener: HTMLButtonElement) => void;
  readonly runOpen: boolean;
  /** The question's run, shown in place of the question, under any linked item. */
  readonly runDetail: ReactNode;
}) {
  const gt = useGT();
  const reason = useAtomValue(workflowReasonsAtom(environmentId)).get(ask.key) ?? "";
  const [reasonFocused, setReasonFocused] = useState(false);
  const { view } = ask;
  const { thread } = ask.question;
  const threadReachable =
    useWorkflowThreadOpen(
      environmentId,
      thread?.environmentId == null ? environmentId : EnvironmentId.make(thread.environmentId),
    ).open !== "unavailable";
  const { run } = row;
  const armedChoice = view.choices.find((choice) => choice.value === armed) ?? null;
  const needsReason = armedChoice?.requireReason === true && reason.trim() === "";
  const locked = answered !== null || closedElsewhere || pending !== null || !canAnswer;
  if (locked && !closedElsewhere && reasonFocused) setReasonFocused(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The run's own header stands in for this one while the run shows; kept mounted so the
          button that opened the run takes focus back when it closes. */}
      <header hidden={runOpen} className="flex shrink-0 items-start gap-2 border-b px-4 py-2.5">
        {narrow ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt("Back to the list")}
            onClick={onBack}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm leading-5 font-semibold break-words">
            {run?.title ?? view.title}
          </h2>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground/80">{kindLabel}</span>
            <span>{run?.workflow}</span>
            <span>
              <T>
                asked{" "}
                <Var>
                  <RelativeLabel value={ask.question.askedAt} />
                </Var>
              </T>
            </span>
          </p>
          {links.inApp.length === 0 && links.external.length === 0 ? null : (
            <div
              role="group"
              aria-label={gt("Linked items")}
              className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5"
            >
              {links.inApp.map((reference, index) => (
                // The item on screen is not offered again; kept mounted, hidden, so the chip
                // that opened it takes focus back when it closes.
                <span
                  key={`${reference.kind}:${reference.key}`}
                  hidden={isShown(reference)}
                  className="flex items-center gap-1"
                >
                  <WorkflowReferenceChip
                    reference={reference}
                    open={isShown(reference)}
                    onOpen={(opener) => onOpenLink(reference, opener)}
                  />
                  {index === 0 ? <Kbd>L</Kbd> : null}
                </span>
              ))}
              {/* Kinds the app has no view for open on the web, and say so with their icon. */}
              {links.external.map((link) => (
                <a
                  key={link.url}
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                >
                  {link.label}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ))}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="compact"
            variant="ghost"
            aria-pressed={runOpen}
            onClick={(event) => onOpenRun(event.currentTarget)}
          >
            <PanelsTopLeftIcon aria-hidden />
            <T>Open run</T>
            <Kbd>O</Kbd>
          </Button>
        </div>
      </header>
      {/* The linked item covers the question rather than replacing it, so the question keeps
          its scroll and nothing around it moves when the item opens or closes. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ScrollArea
          className="min-h-0 flex-1"
          focusRing={false}
          inert={viewer !== null || runDetail !== null}
        >
          <div className="max-w-[72ch] px-4 py-3">
            <h3 className="text-sm font-medium">{view.title}</h3>
            {view.body ? (
              <ChatMarkdown text={view.body} cwd={undefined} className="mt-1.5 text-sm" />
            ) : null}
            <Evidence steps={steps} />
            {stepsError === null ? null : (
              <p className="mt-4 border-t pt-3 text-xs text-destructive-foreground" role="status">
                <T>
                  Could not load what the run did: <Var>{stepsError}</Var>
                </T>
              </p>
            )}
          </div>
        </ScrollArea>
        {runDetail}
        {viewer}
      </div>
      <div className="shrink-0 border-t bg-card px-4 py-3">
        {closedElsewhere ? (
          <p className="text-sm text-muted-foreground">
            <T>
              This question was closed somewhere else, so nothing here can answer it. Press J for
              the next one.
            </T>
          </p>
        ) : answered !== null ? (
          <p className="flex items-center gap-2 text-sm">
            <CheckIcon aria-hidden className="size-4 text-success" />
            <T>
              Answered <Var>{answered}</Var>. The run goes on without you.
            </T>
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]">
            {view.choices.map((choice, index) => {
              const isArmed = choice.value === armed;
              const isPending = choice.value === pending;
              return (
                <button
                  key={choice.value}
                  type="button"
                  data-workflow-choice
                  disabled={locked}
                  aria-pressed={isArmed}
                  // Said, not disabled: disabling would drop the focus a choice has.
                  aria-disabled={unread && !locked ? true : undefined}
                  onClick={(event) => {
                    if (event.detail <= 1) onSubmit(choice);
                  }}
                  className={cn(
                    "flex cursor-pointer flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-start transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:cursor-default disabled:opacity-60",
                    isArmed
                      ? "border-primary bg-primary/8 ring-1 ring-primary"
                      : "hover:border-foreground/25 hover:bg-accent/50",
                  )}
                >
                  <span className="flex w-full items-center gap-2 text-sm font-medium">
                    <Kbd variant="outline">{index + 1}</Kbd>
                    <span dir="auto" className="min-w-0 flex-1 break-words">
                      {choice.value}
                    </span>
                    {isPending ? <Spinner className="size-3.5" /> : null}
                  </span>
                  {choice.description === null ? null : (
                    <span dir="auto" className="text-xs text-muted-foreground">
                      {choice.description}
                    </span>
                  )}
                  {choice.requireReason ? (
                    <span className="text-xs text-muted-foreground">
                      <T>Requires a reason</T>
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
        {/* One field throughout: someone typing as the question closes goes on typing here, not
            into the list's keys. */}
        {answered !== null || (closedElsewhere && !reasonFocused && reason === "") ? null : (
          <Textarea
            ref={reasonRef}
            size="sm"
            rows={2}
            className="mt-2"
            value={reason}
            dir={textDirection(reason) ?? "auto"}
            disabled={locked && !closedElsewhere}
            aria-label={gt("Reason for {title}", { title: view.title })}
            placeholder={gt("Reason (r). Goes with whichever answer you pick.")}
            onFocus={() => setReasonFocused(true)}
            onBlur={() => setReasonFocused(false)}
            onChange={(event) => onReason(event.currentTarget.value)}
          />
        )}
        {closedElsewhere || answered !== null ? null : (
          <>
            <div className="mt-2 flex min-h-6 flex-wrap items-center gap-2">
              <div
                className="flex min-h-5 min-w-0 flex-1 flex-wrap items-center gap-2 text-xs"
                aria-live="polite"
              >
                {pending !== null ? (
                  <span className="text-muted-foreground">
                    <T>
                      Sending <Var>{pending}</Var>…
                    </T>
                  </span>
                ) : error !== null ? (
                  <span className="text-destructive-foreground">
                    <T>
                      Not answered: <Var>{error}</Var>. Nothing changed; try again.
                    </T>
                  </span>
                ) : armedChoice !== null ? (
                  <>
                    <span>
                      {needsReason ? (
                        <T>
                          <Var>{armedChoice.value}</Var> needs a reason. Write it, then press
                        </T>
                      ) : (
                        <T>
                          Answer <Var>{armedChoice.value}</Var>? Press
                        </T>
                      )}
                    </span>
                    <Kbd>
                      {needsReason || reasonFocused
                        ? isMacPlatform(navigator.platform)
                          ? "⌘ Enter"
                          : "Ctrl Enter"
                        : "Enter"}
                    </Kbd>
                    <Button size="xs" variant="ghost" onClick={() => onArm(null)}>
                      <T>Cancel</T>
                      <Kbd>Esc</Kbd>
                    </Button>
                  </>
                ) : !canAnswer ? (
                  <span className="text-muted-foreground">
                    <T>You can read this question but not answer it here.</T>
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    {keysHere ? (
                      <T>Pick with a number, then confirm with Enter, or click a choice.</T>
                    ) : (
                      <T>Click a choice, or press Esc and pick with a number.</T>
                    )}
                  </span>
                )}
              </div>
              {thread === null || !threadReachable ? null : (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-pressed={askThreadShown}
                  onClick={(event) => onOpenAskThread(thread, event.currentTarget)}
                >
                  <BotIcon aria-hidden />
                  <T>Ask the agent first</T>
                </Button>
              )}
            </div>
          </>
        )}
        {others.length === 0 ? null : (
          <div className="mt-2 border-t pt-2 text-xs">
            <p className="text-muted-foreground">
              {gt(
                "{count, plural, one {{count} more question waits in this run} other {{count} more questions wait in this run}}",
                { count: others.length },
              )}
            </p>
            <ul className="mt-1 max-h-24 overflow-y-auto">
              {others.map((other) => (
                <li key={other.key}>
                  <button
                    type="button"
                    dir="auto"
                    className="block max-w-full cursor-pointer truncate rounded-sm py-0.5 text-start underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                    onClick={() => onPickOther(other)}
                  >
                    {other.view.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * What a question adds above its run's own header: the way back to the decision, and the question
 * where it says more than the run's title does.
 */
function RunContext({
  ask,
  kindLabel,
  runTitle,
  onBack,
}: {
  readonly ask: WorkflowInboxAsk;
  readonly kindLabel: string;
  readonly runTitle: string;
  readonly onBack: () => void;
}) {
  const asks = ask.view.title.trim() === runTitle.trim() ? null : ask.view.title;
  return (
    <div className="mb-3 space-y-0.5">
      <div className="-ms-2.5 flex items-center gap-1">
        <Button size="compact" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          <T>Back to decision</T>
          <Kbd>Esc</Kbd>
        </Button>
      </div>
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <span className="font-medium text-warning-foreground">{kindLabel}</span>
        {asks === null ? null : (
          <span dir="auto" className="min-w-0 truncate text-foreground/80">
            {asks}
          </span>
        )}
        <span aria-hidden>·</span>
        <span>
          <T>
            asked{" "}
            <Var>
              <RelativeLabel value={ask.question.askedAt} />
            </Var>
          </T>
        </span>
      </p>
    </div>
  );
}

/** Beside the run's linked items: the key that opens them, and links the app has no view for. */
function LinkActions({
  hasInApp,
  external,
}: {
  readonly hasInApp: boolean;
  readonly external: WorkflowInboxLinks["external"];
}) {
  return (
    <>
      {hasInApp ? <Kbd>L</Kbd> : null}
      {external.map((link) => (
        <a
          key={link.url}
          href={link.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        >
          {link.label}
          <ExternalLinkIcon aria-hidden className="size-3" />
        </a>
      ))}
    </>
  );
}

/** The picked row's run, as its detail or in place of its question: the one run detail. */
function RunLayer({
  boxRef,
  scrollRef,
  covered,
  children,
}: {
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  /** A linked item is open over it, so its controls are out of reach. */
  readonly covered: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    // Its own stacking context: the timeline's marks must not show through a layer over it.
    <div
      ref={boxRef}
      inert={covered}
      className="absolute inset-0 isolate z-10 flex flex-col bg-background"
    >
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt("The run")}
        className="@container/feed min-h-0 flex-1 overflow-y-auto outline-none"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A linked item in the Issues, Pull requests or chat view's own panel, over the question it
 * belongs to, with the way back above it.
 */
function LinkedViewer({
  environmentId,
  tab,
  pane,
  references,
  onPaneChange,
  reference,
  problem,
  runProblem,
  boxRef,
  scrollRef,
  backTo,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly tab: WorkflowPaneTab;
  /** Every item open here, `tab` the one that shows. */
  readonly pane: WorkflowPaneState;
  /** What the run lists, which names the other open items. */
  readonly references: ReadonlyArray<WorkflowRunSubject>;
  readonly onPaneChange: (next: WorkflowPaneState) => void;
  /** What lies under the item, which Back returns to. */
  readonly backTo: "run" | "question";
  /** Null until the run's references load, or when the run has no such item. */
  readonly reference: WorkflowRunSubject | null;
  /** Why the item cannot show, once known: no run named, the run not loading, or no such item. */
  readonly problem: string | null;
  /** The link names no run, or one that is not here: nothing it opens belongs to anything. */
  readonly runProblem: string | null;
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  /** The scrolling body, which takes focus so the item can be read and tabbed through. */
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const openReferencePage = useOpenReferencePage(environmentId);
  // A subject read from the run list says nothing of its state; the panel only shows one it has.
  const full: WorkflowRunReference | null =
    reference === null ? null : { state: null, steps: [], origin: "step", ...reference };
  const threadOf = (candidate: Extract<WorkflowPaneTab, { thread: string }>) =>
    scopeThreadRef(
      candidate.env === undefined ? environmentId : EnvironmentId.make(candidate.env),
      ThreadId.make(candidate.thread),
    );
  const thread = "thread" in tab ? threadOf(tab) : null;
  const threadOpen = useWorkflowThreadOpen(
    environmentId,
    thread?.environmentId ?? environmentId,
  ).open;
  const openThreadPage = useOpenThreadPage();
  const openPage =
    thread !== null
      ? // Nowhere to go while this client neither knows the environment nor reads it through the run's.
        runProblem !== null || threadOpen === "unavailable"
        ? null
        : () => openThreadPage(thread, threadOpen === "linked" ? environmentId : undefined)
      : full === null
        ? null
        : openReferencePage(full);
  const tabs = pane.pane ?? [];
  const activeIndex = activeWorkflowPaneIndex(pane);
  return (
    <div ref={boxRef} className="absolute inset-0 isolate z-20 flex flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        <Button size="compact" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          {backTo === "run" ? <T>Back to run</T> : <T>Back to question</T>}
          <Kbd>Esc</Kbd>
        </Button>
        {tabs.length < 2 ? (
          <span className="flex-1" />
        ) : (
          <div
            role="tablist"
            aria-label={gt("Open beside the run")}
            className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto"
          >
            {tabs.map((candidate, index) => (
              <div
                key={
                  "thread" in candidate
                    ? `thread:${candidate.env ?? ""}:${candidate.thread}`
                    : `${candidate.kind}:${candidate.key}`
                }
                className={cn(
                  "flex max-w-56 min-w-0 shrink-0 items-center rounded-md text-xs",
                  index === activeIndex
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={index === activeIndex}
                  className="flex min-w-0 cursor-pointer items-center gap-1.5 py-1 ps-2 pe-1"
                  onClick={() => onPaneChange(openWorkflowPaneTab(pane, candidate))}
                >
                  {"thread" in candidate ? (
                    <>
                      <BotIcon aria-hidden className="size-3 shrink-0" />
                      <span className="truncate">
                        <WorkflowThreadTabLabel threadRef={threadOf(candidate)} />
                      </span>
                    </>
                  ) : (
                    <ReferenceTabLabel
                      reference={
                        references.find((listed) => showsReference(candidate, listed)) ?? null
                      }
                      fallback={candidate.kind}
                    />
                  )}
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt("Close tab")}
                  onClick={() => onPaneChange(closeWorkflowPaneTab(pane, index))}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </div>
        )}
        {openPage === null ? null : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={thread === null ? gt("Open on its own page") : gt("Open as a full thread")}
            onClick={openPage}
          >
            <Maximize2Icon />
          </Button>
        )}
        {reference?.url == null ? null : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Open on the web")}
            render={<a href={reference.url} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon />
          </Button>
        )}
      </div>
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt("Linked item")}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto outline-none"
      >
        {thread !== null && runProblem === null ? (
          <WorkflowThreadPane
            key={`${thread.environmentId}:${thread.threadId}`}
            viaEnvironmentId={environmentId}
            threadRef={thread}
          />
        ) : full === null ? (
          <p className="p-4 text-xs text-muted-foreground" role="status">
            {problem ?? <T>Loading…</T>}
          </p>
        ) : (
          <WorkflowReferencePanel
            key={`${full.kind}:${full.key}`}
            environmentId={environmentId}
            reference={full}
          />
        )}
      </div>
    </div>
  );
}

function ReferenceTabLabel({
  reference,
  fallback,
}: {
  readonly reference: WorkflowRunSubject | null;
  readonly fallback: string;
}) {
  if (reference === null) return <span className="truncate">{fallback}</span>;
  return (
    <>
      <WorkflowReferenceMark reference={reference} />
      <span className="truncate">{workflowReferenceLabel(reference)}</span>
    </>
  );
}

/** What the run did before it asked, one line per step: enough to decide without opening it. */
function Evidence({ steps: all }: { readonly steps: ReadonlyArray<WorkflowStep> }) {
  const gt = useGT();
  const steps = all.filter((step) => step.kind !== "ask");
  if (steps.length === 0) return null;
  const statusWords = {
    running: gt("running"),
    completed: gt("completed"),
    failed: gt("failed"),
  };
  return (
    <section className="mt-4 border-t pt-3">
      <h4 className="text-xs font-medium text-muted-foreground">
        <T>What the run did</T>
      </h4>
      <ul className="mt-1.5 space-y-1 text-xs">
        {steps.map((step) => (
          <li key={step.name} className="flex min-w-0 gap-2">
            <span
              dir="auto"
              className={cn(
                "w-24 shrink-0 truncate font-medium",
                step.status === "failed" && "text-destructive-foreground",
              )}
            >
              {step.name}
            </span>
            <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
              {(step.said ??
                workflowResultLines(step.result)
                  .map((line) =>
                    line.label === null ? line.value : `${line.label}: ${line.value}`,
                  )
                  .join(", ")) ||
                statusWords[step.status]}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function QueueClear({
  answered,
  hiddenWaiting,
  onShowAll,
}: {
  readonly answered: number;
  readonly hiddenWaiting: number;
  readonly onShowAll: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <CheckIcon aria-hidden className="size-6 text-success" />
      <p className="text-sm font-medium">
        {answered === 0 ? gt("Nothing here waits on you.") : gt("Queue clear.")}
      </p>
      <p className="text-xs text-muted-foreground">
        {answered === 0 ? null : gt("{count} answered in this session. ", { count: answered })}
        {hiddenWaiting > 0
          ? gt(
              "{count, plural, one {{count} more waits outside this filter.} other {{count} more wait outside this filter.}}",
              { count: hiddenWaiting },
            )
          : null}
      </p>
      {hiddenWaiting > 0 ? (
        <Button size="sm" variant="outline" onClick={onShowAll}>
          <T>Show all</T>
        </Button>
      ) : null}
    </div>
  );
}

function Hint({
  keys,
  children,
}: {
  readonly keys: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
      {children}
    </span>
  );
}

/** The keys that work where focus is now, and only those. */
function ShortcutLegend({
  area,
  back,
  deciding,
  hasLinks,
}: {
  readonly area: FocusArea;
  /** What Esc in a layer goes back to. */
  readonly back: "decision" | "run" | "list";
  /** The picked row has a question open, which the list's keys decide. */
  readonly deciding: boolean;
  readonly hasLinks: boolean;
}) {
  const backHint =
    back === "decision" ? (
      <T>back to the decision</T>
    ) : back === "run" ? (
      <T>back to the run</T>
    ) : (
      <T>back to the list</T>
    );
  const gt = useGT();
  return (
    <footer
      aria-label={gt("Keyboard shortcuts")}
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1.5 text-xs text-muted-foreground"
    >
      {area === "viewer" ? (
        <>
          <Hint keys={["↑", "↓"]}>
            <T>scroll</T>
          </Hint>
          <Hint keys={["Tab"]}>
            <T>its controls</T>
          </Hint>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          <Hint keys={["Esc"]}>{backHint}</Hint>
        </>
      ) : area === "viewer-control" || area === "viewer-widget" ? (
        <>
          {area === "viewer-control" ? (
            <Hint keys={["J", "K"]}>
              <T>move</T>
            </Hint>
          ) : null}
          <Hint keys={["Tab", "⇧ Tab"]}>
            <T>move between controls</T>
          </Hint>
          {area === "viewer-control" ? <Hint keys={["Esc"]}>{backHint}</Hint> : null}
        </>
      ) : area === "field" || area === "widget" ? (
        <Hint keys={["Esc"]}>
          <T>back to the list</T>
        </Hint>
      ) : area === "outside" ? null : area === "control" || area === "page" ? (
        <>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          {area === "control" ? (
            <>
              <Hint keys={["Enter"]}>
                <T>press</T>
              </Hint>
              <Hint keys={["Esc"]}>
                <T>back to the list</T>
              </Hint>
            </>
          ) : null}
        </>
      ) : (
        <>
          <Hint keys={["J", "K"]}>
            <T>move</T>
          </Hint>
          {deciding ? (
            <>
              <Hint keys={["1–9"]}>
                <T>pick a choice</T>
              </Hint>
              <Hint keys={["Enter"]}>
                <T>confirm</T>
              </Hint>
              <Hint keys={["Esc"]}>
                <T>cancel</T>
              </Hint>
            </>
          ) : null}
          {hasLinks ? (
            <Hint keys={["L"]}>
              <T>open linked item</T>
            </Hint>
          ) : null}
          {deciding ? (
            <Hint keys={["R"]}>
              <T>reason</T>
            </Hint>
          ) : null}
          <Hint keys={["O"]}>{deciding ? <T>open run</T> : <T>read the run</T>}</Hint>
          <Hint keys={["/"]}>
            <T>filter</T>
          </Hint>
        </>
      )}
    </footer>
  );
}
