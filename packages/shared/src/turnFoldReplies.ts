import type { OrchestrationV2TurnItem, RunId } from "@t3tools/contracts";
import { looksLikeInterimNarration } from "./orchestrationV2Timeline.ts";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

type AssistantMessageDelivery = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["delivery"];

/** One settled turn in order, reduced to what decides which replies a fold keeps visible. */
export type TurnFoldReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: AssistantMessagePhase;
      readonly delivery?: AssistantMessageDelivery;
    }
  | { readonly kind: "steer" }
  /** A settled subagent wake run folded into this turn starts here. */
  | { readonly kind: "wake" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | {
      readonly kind: "work";
      readonly toolName?: string | undefined;
      /** A task's own row. A follow-up to a finished task adds one after the turn's answer. */
      readonly subagent?: true;
      /** How many items the row stands for when the server sent only the first of a long run. */
      readonly count?: number | undefined;
    };

type AssistantReply = Extract<TurnFoldReplyEntry, { readonly kind: "assistant" }>;

const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

const QUESTION_TOOL_RE = /(?:^|[\s._:/-])(?:askuserquestion|ask_question)$/i;
const INTERACTIVE_PAUSE_TOOL_RE =
  /(?:^|[\s._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
// Tools an agent calls to wait or tidy up after it has already answered.
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;
const MAX_HOUSEKEEPING_TOOLS = 4;
// A long answer stays visible across one real tool call before the sign-off, e.g. a notes edit.
const MAX_WORK_AFTER_LONG_ANSWER = 1;
const MIN_ANSWER_LENGTH = 180;
// Trimmed replies longer than this fail isThinReply (<=260) and isShortInterimNarration (<320)
// and exceed the max 1.5x thin-reply ratio (260 * 1.5 = 390).
const LONG_ANSWER_LENGTH = 400;

function isShortInterimNarration(text: string): boolean {
  return (
    text.length < 320 &&
    !text.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(text) &&
    !text.match(LIST_ITEM_RE) &&
    looksLikeInterimNarration(text)
  );
}

/** A short sign-off with no headings, code, tables, or real list. */
function isThinReply(text: string): boolean {
  return (
    text.length <= 260 &&
    !RICH_STRUCTURE_RE.test(text) &&
    (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  );
}

const INTERACTIVE_REQUEST_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
  "handoff_request",
]);

/** How a non-reply turn item counts between two replies. Anything unlisted is work. */
export function turnItemFoldReplyEntry(
  item:
    | (Pick<OrchestrationV2TurnItem, "type"> & { readonly toolName?: string | null | undefined })
    | undefined,
): TurnFoldReplyEntry {
  if (item?.type === "reasoning") return { kind: "reasoning" };
  if (item !== undefined && INTERACTIVE_REQUEST_TYPES.has(item.type)) {
    return { kind: "interactive-pause" };
  }
  if (item?.type === "subagent") return { kind: "work", subagent: true };
  return {
    kind: "work",
    toolName: item?.type === "dynamic_tool" ? (item.toolName ?? undefined) : undefined,
  };
}

function isAsyncAssistantReply(
  entry: TurnFoldReplyEntry,
): entry is AssistantReply & { readonly delivery: "async" } {
  return entry.kind === "assistant" && entry.delivery === "async";
}

function toolMatches(entry: TurnFoldReplyEntry, pattern: RegExp): boolean {
  return entry.kind === "work" && entry.toolName !== undefined && pattern.test(entry.toolName);
}

/** The reply reached by walking back from `index` past reasoning and whatever `skip` accepts. */
function replyBefore(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  index: number,
  skip: (entry: TurnFoldReplyEntry) => boolean,
): AssistantReply | null {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const entry = entries[cursor]!;
    if (entry.kind === "reasoning" || skip(entry)) continue;
    return entry.kind === "assistant" ? entry : null;
  }
  return null;
}

/** A reply long enough to be an answer rather than narration between tool calls. */
export function isSubstantiveReply(reply: { readonly text: string }): boolean {
  const text = reply.text.trim();
  return text.length >= 120 && !isShortInterimNarration(text);
}

/**
 * Replies a collapsed turn keeps visible besides its last one: mid-turn async
 * notifications, the reply before an answered question, the reply a steer
 * responded to, the answer a subagent wake followed, and the answer a short
 * sign-off followed.
 */
export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (isAsyncAssistantReply(entry)) {
      retained.add(entry.id);
      continue;
    }
    if (entry.kind === "question-answer") {
      const reply = replyBefore(
        entries,
        index,
        (skipped) => isAsyncAssistantReply(skipped) || toolMatches(skipped, QUESTION_TOOL_RE),
      );
      if (reply !== null && reply.phase !== "commentary") retained.add(reply.id);
    }
    if (entry.kind === "steer") {
      let crossedPause = false;
      const reply = replyBefore(entries, index, (skipped) => {
        if (isAsyncAssistantReply(skipped)) return true;
        const pause =
          skipped.kind === "interactive-pause" ||
          skipped.kind === "question-answer" ||
          toolMatches(skipped, INTERACTIVE_PAUSE_TOOL_RE);
        crossedPause ||= pause;
        return pause;
      });
      if (reply === null || reply.phase === "commentary") continue;
      if (crossedPause || isSubstantiveReply(reply)) retained.add(reply.id);
    }
    if (entry.kind === "wake") {
      const reply = replyBefore(
        entries,
        index,
        (skipped) =>
          isAsyncAssistantReply(skipped) || (skipped.kind === "work" && skipped.subagent === true),
      );
      if (reply !== null && reply.phase !== "commentary" && isSubstantiveReply(reply)) {
        retained.add(reply.id);
      }
    }
  }

  const terminalIndex = entries.findLastIndex(
    (entry) => entry.kind === "assistant" && !isAsyncAssistantReply(entry),
  );
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return retained;
  const terminalText = terminal.text.trim();
  if (!isThinReply(terminalText)) return retained;
  let housekeepingTools = 0;
  let workItems = 0;
  const reply = replyBefore(entries, terminalIndex, (skipped) => {
    if (skipped.kind === "wake") return true;
    if (skipped.kind === "assistant") {
      return isAsyncAssistantReply(skipped) || skipped.text.trim().length < MIN_ANSWER_LENGTH;
    }
    if (toolMatches(skipped, HOUSEKEEPING_TOOL_RE)) {
      housekeepingTools += 1;
      return housekeepingTools <= MAX_HOUSEKEEPING_TOOLS;
    }
    if (skipped.kind !== "work") return false;
    workItems += skipped.count ?? 1;
    return workItems <= MAX_WORK_AFTER_LONG_ANSWER;
  });
  if (reply === null || reply.phase !== undefined) return retained;
  const text = reply.text.trim();
  if (workItems > 0 && text.length < LONG_ANSWER_LENGTH) return retained;
  if (text.length >= terminalText.length * 1.5 && !isShortInterimNarration(text)) {
    retained.add(reply.id);
  }
  return retained;
}

/** Match wakes to the launching run first. A visible answer starts a new fold for the next
 * wake, and subsequent brief updates belong to that fold until another answer. */
export function wakeFoldTargets<Entry>(
  groups: ReadonlyMap<
    RunId,
    {
      entries: ReadonlyArray<Entry>;
      wakeSegments: ReadonlyArray<{ startIndex: number; runId: RunId }>;
    }
  >,
  retained: ReadonlySet<string>,
  replyFor: (entry: Entry) => TurnFoldReplyEntry | null,
) {
  const targets = new Map<RunId, RunId>();
  for (const [runId, group] of groups) {
    let target = runId;
    let start = 0;
    for (const wake of group.wakeSegments) {
      for (let index = wake.startIndex - 1; index >= start; index--) {
        const reply = replyFor(group.entries[index]!);
        if (reply?.kind !== "assistant" || reply.delivery === "async") continue;
        if (
          retained.has(reply.id) &&
          (reply.phase === "final_answer" || isSubstantiveReply(reply))
        ) {
          target = wake.runId;
        }
        break;
      }
      if (target !== runId) targets.set(wake.runId, target);
      start = wake.startIndex;
    }
  }
  return targets;
}
