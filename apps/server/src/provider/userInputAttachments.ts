import type {
  ProviderUserInputAnswers,
  ProviderUserInputFreeformAnswers,
  UserInputAttachments,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as DocumentText from "./DocumentText.ts";
class UserInputAttachmentError extends Schema.TaggedError<UserInputAttachmentError>()(
  "UserInputAttachmentError",
  {
    operation: Schema.String,
    issue: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const quoteReference = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/** Keep provider answer protocols unchanged; paths refer to files on the provider's server. */
export const appendUserInputAttachmentPaths = Effect.fn("appendUserInputAttachmentPaths")(
  function* (input: {
    answers: ProviderUserInputAnswers;
    attachmentsByQuestionId?: UserInputAttachments | undefined;
    attachmentsDir: string;
  }) {
    const answers = new Map(Object.entries(input.answers));
    const fs = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    for (const [questionId, attachments] of Object.entries(input.attachmentsByQuestionId ?? {})) {
      if (attachments.length === 0) continue;
      const references: string[] = [];
      for (const attachment of attachments) {
        const path = resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment });
        if (
          !path ||
          !(yield* fs.exists(path).pipe(
            Effect.mapError(
              (cause) =>
                new UserInputAttachmentError({
                  operation: "respondToUserInput",
                  issue: `Could not access attachment '${attachment.name}'.`,
                  cause,
                }),
            ),
          ))
        ) {
          return yield* new UserInputAttachmentError({
            operation: "respondToUserInput",
            issue: `Attachment '${attachment.name}' is no longer available. Attach it again.`,
          });
        }
        const extracted = yield* documents.ensure(path);
        references.push(
          `Attached ${attachment.type} ${quoteReference(attachment.name)}: ${quoteReference(path)}${extracted ? ` (text extracted to: ${quoteReference(extracted)})` : ""}`,
        );
      }
      const answer = answers.get(questionId);
      const text = references.join("\n");
      answers.set(
        questionId,
        Array.isArray(answer)
          ? [...answer, text]
          : typeof answer === "string" && answer.length > 0
            ? `${answer}\n\n${text}`
            : text,
      );
    }
    return Object.fromEntries(answers);
  },
);

/**
 * Keeps the typed-text list in step with answers that gained attachment references: the
 * references are free text, and typed text they were appended to is now longer. A chosen option
 * stays chosen; providers already tell it from its references.
 */
export function freeformAnswersWithAttachments(input: {
  before: ProviderUserInputAnswers;
  after: ProviderUserInputAnswers;
  freeformAnswers: ProviderUserInputFreeformAnswers | undefined;
}): ProviderUserInputFreeformAnswers | undefined {
  if (input.freeformAnswers === undefined) return undefined;
  const result = new Map(Object.entries(input.freeformAnswers));
  for (const [questionId, after] of Object.entries(input.after)) {
    const before = Object.hasOwn(input.before, questionId) ? input.before[questionId] : undefined;
    if (before === after) continue;
    const typed = result.get(questionId) ?? [];
    const references = Array.isArray(after) ? after.at(-1) : after;
    if (typeof references !== "string") continue;
    if (Array.isArray(after)) result.set(questionId, [...typed, references]);
    else if (typeof before !== "string" || before === "") result.set(questionId, [references]);
    else if (typed.includes(before)) {
      result.set(
        questionId,
        typed.map((entry) => (entry === before ? references : entry)),
      );
    }
  }
  return Object.fromEntries(result);
}
