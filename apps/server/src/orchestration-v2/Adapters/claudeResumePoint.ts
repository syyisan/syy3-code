import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

// The history worker loads this file, so it must not import the adapter.

const decodeClaudeHistoryMessages = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      type: Schema.String,
      uuid: Schema.String,
      isQueuedCommand: Schema.optional(Schema.Unknown),
      message: Schema.Struct({ content: Schema.Unknown, model: Schema.optional(Schema.Unknown) }),
    }),
  ),
);

/** All the server needs from a saved history to resume it, whatever the history's length. */
export const ClaudeResumePoint = Schema.Struct({
  resumeSessionAt: Schema.optionalKey(Schema.String),
  endsOnFailedRequest: Schema.Boolean,
});
export type ClaudeResumePoint = typeof ClaudeResumePoint.Type;

export interface ClaudeHistoryMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: { readonly content: unknown; readonly model?: unknown };
}

// The placeholder reply the CLI records for a failed request.
export function claudeHistoryEndsOnFailedRequest(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): boolean {
  const last = messages.at(-1);
  return last?.type === "assistant" && last.message.model === "<synthetic>";
}

// Claude's interactive reply-on-resume removes native abort rows before querying the saved history.
export function claudeMessagesBeforeTrailingAborts(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): number {
  let end = messages.length;
  let toolInterrupted = false;
  while (end > 0) {
    const message = messages[end - 1]!;
    const content = message.message.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (message.type !== "user" || !Array.isArray(blocks) || blocks.length === 0) break;
    const stop = blocks.every(
      (block: unknown) =>
        Predicate.isObject(block) &&
        block.type === "text" &&
        (block.text === "[Request interrupted by user]" ||
          block.text === "[Request interrupted by user for tool use]"),
    );
    if (stop) {
      toolInterrupted ||= blocks.some(
        (block: unknown) =>
          Predicate.isObject(block) && block.text === "[Request interrupted by user for tool use]",
      );
      end--;
      continue;
    }
    if (
      toolInterrupted &&
      blocks.every(
        (block: unknown) =>
          Predicate.isObject(block) &&
          block.type === "tool_result" &&
          block.is_error === true &&
          typeof block.content === "string" &&
          block.content.startsWith("The user doesn't want to proceed with this tool use."),
      )
    ) {
      end--;
      continue;
    }
    break;
  }
  return end;
}

export function claudeResumeSessionAt(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages);
  if (end === messages.length) return undefined;
  // A steer taken mid-turn is stored only as a queued_command attachment, so the CLI cannot resume at it.
  while (end > 0 && messages[end - 1]!.isQueuedCommand === true) end--;
  return messages[end - 1]?.uuid;
}

/** Where to resume a saved history. `pinnedAt` is the last message the thread keeps. */
export function claudeResumePoint(
  savedMessages: ReadonlyArray<unknown>,
  pinnedAt: string | undefined,
): ClaudeResumePoint {
  const messages = decodeClaudeHistoryMessages(savedMessages);
  const boundary =
    pinnedAt === undefined
      ? messages.length
      : messages.findIndex((message) => message.uuid === pinnedAt) + 1;
  const history = messages.slice(0, boundary);
  const resumeSessionAt = claudeResumeSessionAt(history) ?? pinnedAt;
  return {
    ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
    endsOnFailedRequest: claudeHistoryEndsOnFailedRequest(history),
  };
}
