import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import type { ThreadId } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { msg } from "gt-react";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { MessageResolver } from "~/i18n/messages";

export interface TerminalContextSelection {
  terminalId: string;
  terminalLabel: string;
  lineStart: number;
  lineEnd: number;
  text: string;
}

export interface TerminalContextDraft extends TerminalContextSelection {
  id: string;
  threadId: ThreadId;
  createdAt: string;
}

export const INLINE_TERMINAL_CONTEXT_PLACEHOLDER = "\uFFFC";

export interface TerminalContextReferenceSource {
  id: string;
  terminalLabel: string;
  lineStart: number;
  lineEnd: number;
}

export function formatTerminalContextReference(context: TerminalContextReferenceSource): string {
  return formatComposerContextReference({
    kind: "terminal",
    contextId: toKindScopedComposerContextId("terminal", context.id),
    label: formatTerminalContextLabel(context),
  });
}

export function normalizeTerminalContextText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
}

function hasTerminalContextText(context: { text: string }): boolean {
  return normalizeTerminalContextText(context.text).length > 0;
}

export function isTerminalContextExpired(context: { text: string }): boolean {
  return !hasTerminalContextText(context);
}

export function filterTerminalContextsWithText<T extends { text: string }>(
  contexts: ReadonlyArray<T>,
): T[] {
  return contexts.filter((context) => hasTerminalContextText(context));
}

function formatTerminalContextRange(selection: { lineStart: number; lineEnd: number }): string {
  return selection.lineStart === selection.lineEnd
    ? `line ${selection.lineStart}`
    : `lines ${selection.lineStart}-${selection.lineEnd}`;
}

export function formatTerminalContextLabel(selection: {
  terminalLabel: string;
  lineStart: number;
  lineEnd: number;
}): string {
  return `${selection.terminalLabel} ${formatTerminalContextRange(selection)}`;
}

export function terminalContextDisplayLabel(
  {
    terminalLabel,
    lineStart,
    lineEnd,
  }: Pick<TerminalContextSelection, "terminalLabel" | "lineStart" | "lineEnd">,
  resolve: MessageResolver,
): string {
  return lineStart === lineEnd
    ? resolve(msg("{terminalLabel} line {lineStart}", { terminalLabel, lineStart }))
    : resolve(
        msg("{terminalLabel} lines {lineStart}-{lineEnd}", { terminalLabel, lineStart, lineEnd }),
      );
}

export function terminalContextDisplayLabels(
  contexts: ReadonlyArray<TerminalContextReferenceSource>,
  resolve: MessageResolver,
): ReadonlyMap<string, string> {
  return new Map(
    contexts.map((context) => [
      toKindScopedComposerContextId("terminal", context.id),
      terminalContextDisplayLabel(context, resolve),
    ]),
  );
}

const HIDDEN_MODEL_PREFIX = "model\u0000:";

/** The first line of an unsent prompt, with its chips as plain text; empty without any text. */
function draftPromptPreview(
  prompt: string,
  labelFor: Parameters<typeof replaceComposerContextReferences>[1],
): string {
  const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";
  // Only the user's own text names models: chip labels hide `model:` from the scan, and quotes expand after it.
  const prose = replaceComposerContextReferences(prompt, (reference) =>
    labelFor(reference).replaceAll("model:", HIDDEN_MODEL_PREFIX),
  );
  return firstLine(
    assistantCitationsToPlainText(
      composerModelMentionsToPlainText(
        firstLine(composerFileLinksToPlainText(prose)),
        (_source, { model }) => model,
      ).replaceAll(HIDDEN_MODEL_PREFIX, "model:"),
    ),
  );
}

/** An unsent draft's row text, its terminal chips named in the user's language. */
export function composerDraftPreview(
  draft: {
    readonly prompt: string;
    readonly terminalContexts: ReadonlyArray<TerminalContextReferenceSource>;
  },
  resolve: MessageResolver,
): string {
  const terminalLabels = terminalContextDisplayLabels(draft.terminalContexts, resolve);
  return draftPromptPreview(
    draft.prompt,
    (reference) =>
      (reference.kind === "terminal" ? terminalLabels.get(reference.contextId) : undefined) ??
      reference.label,
  );
}

export function migrateLegacyTerminalContextPlaceholders(
  prompt: string,
  contexts: ReadonlyArray<TerminalContextReferenceSource>,
): string {
  if (!prompt.includes(INLINE_TERMINAL_CONTEXT_PLACEHOLDER)) return prompt;
  let index = 0;
  return prompt.replaceAll(INLINE_TERMINAL_CONTEXT_PLACEHOLDER, () => {
    const context = contexts[index];
    index += 1;
    return context ? formatTerminalContextReference(context) : "";
  });
}
