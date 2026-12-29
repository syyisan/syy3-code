import {
  REPLY_SUGGESTION_MAX_CHARS,
  REPLY_SUGGESTION_MAX_COUNT,
  REPLY_SUGGESTION_MIN_COUNT,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Result from "effect/Result";

// Reject C0/C1 control characters and line/paragraph separators before trimming so trailing
// newlines or tabs never sneak past validation.
const CONTROL_OR_LINE_BREAK_PATTERN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
// Reject Unicode Default_Ignorable and BiDi controls, preserving only emoji ZWJ and VS15/VS16
// so visible button labels always match the text sent without breaking emoji sequences.
const INVISIBLE_OR_BIDI_PATTERN =
  /[\p{Default_Ignorable_Code_Point}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const ALLOWED_EMOJI_JOINERS = new Set(["\u200D", "\uFE0E", "\uFE0F"]);

function hasForbiddenInvisibleChar(value: string): boolean {
  for (const char of value) {
    if (INVISIBLE_OR_BIDI_PATTERN.test(char) && !ALLOWED_EMOJI_JOINERS.has(char)) {
      return true;
    }
  }
  return false;
}

function hasVisibleCharacter(value: string): boolean {
  for (const char of value) {
    if (!ALLOWED_EMOJI_JOINERS.has(char) && !/\s/u.test(char)) {
      return true;
    }
  }
  return false;
}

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
    if (CONTROL_OR_LINE_BREAK_PATTERN.test(raw) || hasForbiddenInvisibleChar(raw)) {
      return Result.fail({
        problem:
          "Reply suggestions must be single-line visible text without control or invisible characters.",
      });
    }
    // Collapse horizontal whitespace once on the server so rendered labels and sent text match.
    const collapsed = raw.trim().replace(/\s+/gu, " ");
    if (collapsed.length === 0 || !hasVisibleCharacter(collapsed)) {
      return Result.fail({
        problem: "Reply suggestions must not be empty.",
      });
    }
    if (Array.from(collapsed).length > REPLY_SUGGESTION_MAX_CHARS) {
      return Result.fail({
        problem: `Each reply suggestion must be at most ${REPLY_SUGGESTION_MAX_CHARS} characters.`,
      });
    }
    const key = collapsed.toLowerCase();
    if (seen.has(key)) {
      return Result.fail({
        problem: "Reply suggestions must not contain duplicates.",
      });
    }
    seen.add(key);
    normalized.push(collapsed);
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
