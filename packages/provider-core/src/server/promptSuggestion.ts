import { isCompactionCommandMessage, isDelegatedAppThread } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import type { ProviderAdapterV2TurnInput } from "./ProviderAdapter.ts";

// A delivered steer has its own sender and attachments, with no inline history from the opening prompt.
export function promptSuggestionSource(
  turn: ProviderAdapterV2TurnInput,
  steer: ProviderAdapterV2TurnInput["message"] | undefined,
): Pick<
  ProviderAdapterV2TurnInput,
  "appThread" | "message" | "inlineContextLength" | "resume" | "restartContinuationOfRunId"
> {
  return steer === undefined ? turn : { appThread: turn.appThread, message: steer };
}

// Check the current send. Tasks inherit their author's identity and imports lose the original sender.
export function canSuggestPrompt(
  turn: Pick<
    ProviderAdapterV2TurnInput,
    "appThread" | "message" | "resume" | "restartContinuationOfRunId"
  >,
): boolean {
  const { message } = turn;
  return (
    !turn.resume &&
    turn.restartContinuationOfRunId === undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" ||
      message.creationSource === "mobile" ||
      // The orchestrator sends a person's question card answer as `server`.
      message.messageId.startsWith("async-answer:")) &&
    message.scheduledTaskId === undefined &&
    !isDelegatedAppThread(turn.appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}

const ATTACHMENT_PLACEHOLDER_OPENING = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(
  0,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.indexOf("."),
).toLowerCase();

// Suggestions insert only text. A model can echo the placeholder from any earlier upload,
// sometimes cut short, so match its opening rather than the whole string.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  const unprefixed = suggestion.replace(/^Ultrathink:\s*/i, "").toLowerCase();
  if (unprefixed.startsWith(ATTACHMENT_PLACEHOLDER_OPENING)) return true;
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.slice(turn.inlineContextLength).trim().toLowerCase() ===
      suggestion.toLowerCase()
  );
}

/** The trimmed suggestion to offer after `turn`, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  turn: Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength" | "appThread">,
  suggestion: string,
): string | null {
  const text = suggestion.trim();
  // Delegated completion wakes and PR watch updates arrive as user input, so a prediction can
  // imitate one. Models asked to reply with nothing sometimes send a lone dash or ellipsis.
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    isDelegatedAppThread(turn.appThread) ||
    text.startsWith("Delegated task") ||
    /^Update on pull request #\d+(?: \(|[,:])/i.test(text) ||
    repeatsAttachmentPrompt(turn, text)
  ) {
    return null;
  }
  return text;
}
