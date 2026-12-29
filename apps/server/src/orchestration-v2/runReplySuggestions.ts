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
// Valid emoji sequences (RGI emoji plus non-ASCII emoji text presentation with VS15) are stripped
// before checking for invisible or BiDi characters so ZWJ/VS15/VS16 are only allowed inside emoji.
const VALID_EMOJI_SEQUENCE_PATTERN = /\p{RGI_Emoji}|(?![0-9#*])\p{Emoji}\uFE0E/gv;
const FORBIDDEN_INVISIBLE_OR_BIDI_PATTERN =
  /[\p{Default_Ignorable_Code_Point}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u200D\uFE0E\uFE0F]/u;

function hasForbiddenInvisibleChar(value: string): boolean {
  const withoutEmoji = value.replace(VALID_EMOJI_SEQUENCE_PATTERN, "");
  return FORBIDDEN_INVISIBLE_OR_BIDI_PATTERN.test(withoutEmoji);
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
    if (collapsed.length === 0) {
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
