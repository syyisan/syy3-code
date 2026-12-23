import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

const ATTACHMENT_PATH_SUFFIX =
  /^("(?:[^"\\]|\\.)*")(?: \(text extracted to: "(?:[^"\\]|\\.)*"\))?$/;

// Stored files are named by the server-made attachment id, so typed text that only names the file is kept.
function isStoredAttachmentPath(quoted: string, attachmentId: string): boolean {
  let fileName: string | undefined;
  try {
    fileName = String(JSON.parse(quoted)).split(/[\\/]/).at(-1);
  } catch {
    return false;
  }
  return fileName === attachmentId || fileName?.startsWith(`${attachmentId}.`) === true;
}

type AnswerAttachment = UserInputAttachmentAnswerPayload["attachmentsByQuestionId"][string][number];

function isAttachmentPathBlock(text: string, attachments: readonly AnswerAttachment[]): boolean {
  const lines = text.split("\n");
  return (
    lines.length === attachments.length &&
    lines.every((line, index) => {
      const attachment = attachments[index];
      if (!attachment) return false;
      const prefix = `Attached ${attachment.type} ${JSON.stringify(attachment.name)}: `;
      if (!line.startsWith(prefix)) return false;
      const path = ATTACHMENT_PATH_SUFFIX.exec(line.slice(prefix.length))?.[1];
      return path !== undefined && isStoredAttachmentPath(path, attachment.id);
    })
  );
}

// Mirrors appendUserInputAttachmentPaths in apps/server/src/provider/userInputAttachments.ts.
function stripAttachmentPathLines(
  value: unknown,
  attachments: readonly AnswerAttachment[] | undefined,
): unknown {
  if (!attachments || attachments.length === 0) return value;
  if (typeof value === "string") {
    if (isAttachmentPathBlock(value, attachments)) return "";
    const lines = value.split("\n");
    const start = lines.length - attachments.length;
    return start >= 2 &&
      lines[start - 1] === "" &&
      isAttachmentPathBlock(lines.slice(start).join("\n"), attachments)
      ? lines.slice(0, start - 1).join("\n")
      : value;
  }
  if (!Array.isArray(value)) return value;
  const last = value.at(-1);
  if (typeof last !== "string" || !isAttachmentPathBlock(last, attachments)) return value;
  return value.length === 1 ? "" : value.slice(0, -1);
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: MFunctionType = mFallback,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  const entries = Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = stripAttachmentPathLines(answer.answers[id], answer.attachmentsByQuestionId[id]);
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text:
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0
          ? resolve(msg("None selected"))
          : getQuestionAnswerText(value, question),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
