import { resolveQueuedEditExit } from "@t3tools/client-runtime/queued-run-edit";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  ComposerContextId,
  ComposerContextRecord,
  EnvironmentId,
  ModelSelection,
  OrchestrationMessageContext,
  ResponseContextRecord,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  resolveComposerDraftKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { msg } from "gt-react";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
  subscribePreparingComposerImages,
} from "./preparingComposerImages";
import { m } from "../../i18n/messages";

import { movePendingKeys } from "./pendingKeys";
import { discardComposerDraftContent } from "../../lib/discardComposerDraft";
import {
  attachmentContextRecord,
  isSameComposerContextPayload,
} from "../../lib/composerContextRecords";
import { removeInlineContextReference } from "../../lib/composerContextReferences";

export function isQueuedImageAttachment(
  attachment: ChatAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export function isQueuedFileAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function attachmentContextIdsForRecord(
  context: OrchestrationMessageContext | undefined,
  attachment: Pick<ChatAttachment, "id" | "type">,
): ComposerContextId[] {
  return (context?.records ?? []).flatMap((record) =>
    record.kind === attachment.type &&
    "attachmentId" in record &&
    record.attachmentId === attachment.id
      ? [record.contextId]
      : [],
  );
}

export function matchRestorableQueuedAttachment(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly record: Extract<ComposerContextRecord, { kind: "image" | "file" }>;
  readonly removedQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds: ReadonlyArray<ComposerContextId>;
  }>;
}): { readonly attachment: ChatAttachment; readonly contextId: ComposerContextId } | null {
  if (input.sourceEnvironmentId !== input.environmentId) return null;
  const match = input.removedQueuedAttachments.find(
    ({ attachment, contextIds }) =>
      (isQueuedImageAttachment(attachment) || isQueuedFileAttachment(attachment)) &&
      attachment.type === input.record.kind &&
      contextIds.some((contextId) =>
        isSameComposerContextPayload(
          attachmentContextRecord({
            attachment,
            attachmentId: attachment.id,
            contextId,
          }),
          input.record,
        ),
      ),
  );
  if (!match || match.contextIds.length === 0) return null;
  const contextId =
    match.contextIds.find((candidate) => candidate === input.record.contextId) ??
    match.contextIds[0]!;
  return { attachment: match.attachment, contextId };
}

export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  discardComposerDraftContent(target);
  useComposerDraftStore.getState().clearDraftThread(target);
}

function threadSendUnsettled(target: ComposerThreadTarget): boolean {
  const state = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(state, target);
  return key !== null && state.unsettledSendsByThreadKey[key] !== undefined;
}

const hasPreparingImages = (target: ComposerThreadTarget) =>
  countPreparingComposerImages(composerTargetKey(target)) > 0;

interface QueuedMessageEditRecovery {
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly originalReplyTo: ResponseContextRecord | null;
  readonly removedExistingAttachment?: boolean;
  readonly existingAttachmentContextIds?: ReadonlyArray<string>;
  /** Waits for a thread draft in the way instead of dropping the edit. */
  readonly waitForThreadDraft?: boolean;
}

/** "waiting" leaves both drafts alone; `settleQueuedMessageEdit` tries again later. */
export function recoverQueuedMessageEdit(
  input: QueuedMessageEditRecovery,
): "kept" | "discarded" | "clean" | "waiting" {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.editTarget);
  const strippedPrompt =
    draft && (input.existingAttachmentContextIds?.length ?? 0) > 0
      ? input.existingAttachmentContextIds!.reduce(
          (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
          draft.prompt,
        )
      : draft?.prompt;
  const recoveredDraft =
    draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt
      ? { ...draft, prompt: strippedPrompt }
      : draft;
  const modelSelection = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const modelChanged =
    modelSelection !== undefined && !Equal.equals(modelSelection, input.originalModelSelection);
  const editChanged =
    modelChanged ||
    input.removedExistingAttachment === true ||
    !Equal.equals(draft?.replyTo ?? null, input.originalReplyTo) ||
    hasPreparingImages(input.editTarget) ||
    (draft !== null &&
      (draft.prompt !== input.originalText || draft.images.length > 0 || draft.files.length > 0));
  // A cleared edit has nothing to put back, so it can only be discarded.
  const hasEdit =
    composerDraftHasUserContent(recoveredDraft) || hasPreparingImages(input.editTarget);
  const threadHasDraft =
    composerDraftHasUserContent(store.getComposerDraft(input.threadTarget)) ||
    hasPreparingImages(input.threadTarget);
  const waits = threadHasDraft
    ? input.waitForThreadDraft === true
    : threadSendUnsettled(input.threadTarget);
  if (editChanged && hasEdit && waits) return "waiting";
  const recovery = resolveQueuedEditExit({
    editChanged,
    threadDraftEmpty: hasEdit && !threadHasDraft,
  });
  // Keys can join an occupied draft without copying the original queued message back into it.
  const movedKeys = movePendingKeys(
    composerTargetKey(input.editTarget),
    composerTargetKey(input.threadTarget),
  );
  if (recovery === "kept") {
    if (draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt) {
      store.setPrompt(input.editTarget, strippedPrompt);
    }
    store.moveComposerContent(input.editTarget, input.threadTarget);
    movePreparingComposerImagesToThread(composerTargetKey(input.editTarget), input.threadTarget);
    if (modelChanged)
      store.setModelSelection(input.threadTarget, modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    store.clearComposerContent(input.editTarget);
    store.clearDraftThread(input.editTarget);
  } else {
    discardQueuedEditDraft(input.editTarget);
  }
  return movedKeys && recovery === "clean" ? "kept" : recovery;
}

/** Edits whose run left the queue and whose draft waits for the thread's composer to be free. */
const waitingEditTargets = new Set<ComposerThreadTarget>();

export const isQueuedEditWaiting = (editTarget: ComposerThreadTarget) =>
  waitingEditTargets.has(editTarget);

/**
 * Recovers an edit whose run left the queue. The composer looks empty during a send, but a failed
 * send needs it to restore the message, so the edit then stays in its own draft until the composer
 * is free. `onSettled` is not called when the waiting edit is gone by then.
 */
export function settleQueuedMessageEdit(
  input: QueuedMessageEditRecovery,
  onSettled: (recovery: "kept" | "discarded" | "clean") => void,
): void {
  const { editTarget, threadTarget } = input;
  const recovery = recoverQueuedMessageEdit(input);
  if (recovery !== "waiting") {
    onSettled(recovery);
    return;
  }
  if (waitingEditTargets.has(editTarget)) return;
  waitingEditTargets.add(editTarget);
  const retry = () => {
    const state = useComposerDraftStore.getState();
    const hasEdit =
      composerDraftHasUserContent(state.getComposerDraft(editTarget)) ||
      hasPreparingImages(editTarget);
    const threadBusy =
      threadSendUnsettled(threadTarget) ||
      composerDraftHasUserContent(state.getComposerDraft(threadTarget)) ||
      hasPreparingImages(threadTarget);
    if (hasEdit && threadBusy) return;
    unsubscribeDrafts();
    unsubscribeImages();
    waitingEditTargets.delete(editTarget);
    if (hasEdit) settleQueuedMessageEdit(input, onSettled);
  };
  const unsubscribeDrafts = useComposerDraftStore.subscribe(retry);
  const unsubscribeImages = subscribePreparingComposerImages(retry);
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error(m(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}
