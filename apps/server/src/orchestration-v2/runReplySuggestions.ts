import {
  REPLY_SUGGESTION_MAX_CHARS,
  REPLY_SUGGESTION_MAX_COUNT,
  REPLY_SUGGESTION_MIN_COUNT,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Result from "effect/Result";

// Reject C0/C1 control characters, line/paragraph separators, and Unicode BiDi override controls
// so every button displays the exact single-line text it sends without hidden spoofing.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

export type ReplySuggestionsValidationFailure = {
  readonly problem: string;
};

export function validateReplySuggestions(
  replies: ReadonlyArray<string>,
): Result.Result<ReadonlyArray<string>, ReplySuggestionsValidationFailure> {
  if (replies.length < REPLY_SUGGESTION_MIN_COUNT || replies.length > REPLY_SUGGESTION_MAX_COUNT) {
    return Result.fail({
      problem: `Provide between ${REPLY_SUGGESTION_MIN_COUNT} and ${REPLY_SUGGESTION_MAX_COUNT} reply suggestions.`,
    });
  }

  const normalized: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of replies) {
    if (CONTROL_CHAR_PATTERN.test(raw)) {
      return Result.fail({
        problem: "Reply suggestions must be single-line text without control characters.",
      });
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return Result.fail({
        problem: "Reply suggestions must not be empty.",
      });
    }
    if (Array.from(trimmed).length > REPLY_SUGGESTION_MAX_CHARS) {
      return Result.fail({
        problem: `Each reply suggestion must be at most ${REPLY_SUGGESTION_MAX_CHARS} characters.`,
      });
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return Result.fail({
        problem: "Reply suggestions must not contain duplicates.",
      });
    }
    seen.add(key);
    normalized.push(trimmed);
  }

  return Result.succeed(normalized);
}

/** Delegated children, subagents, and workflow steps report to an agent or engine, not reply buttons. */
export function isThreadEligibleForReplySuggestions(
  thread: Pick<OrchestrationV2AppThread, "delegatedFrom" | "workflowRun" | "lineage">,
): boolean {
  return (
    thread.delegatedFrom === undefined &&
    thread.workflowRun === undefined &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.workflowStep !== true
  );
}
