import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type ComposerContextRecord,
  ThreadHandoffError,
  type OrchestratorMcpThreadImportInput,
  type ThreadId,
  type EnvironmentId,
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  type ThreadHandoffAttachmentNotice,
  ThreadHandoffAttachmentOmission,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Mime from "effect/http/Mime";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import {
  parseAttachmentUuid,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import { GUEST_UPLOAD_HEADER_BYTES, matchesImageSignature } from "../../guest/guestAttachments.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";
import * as ImportedHistory from "../../orchestration-v2/importedHistory.ts";

export const safeAttachmentName = (name: string) => {
  const clean =
    name
      .replace(/[\p{Cc}<>:"/\\|?*\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "_")
      .trim()
      .replace(/[. ]+$/, "") || "attachment";
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(clean)
    ? `_${clean.slice(0, 254)}`
    : clean;
};

export const attachmentMimeType = (type: string, name: string, mimeType: string) =>
  type === "image"
    ? mimeType.toLowerCase()
    : Option.getOrElse(Mime.getType(name), () => "application/octet-stream");

const encodeOmissions = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(ThreadHandoffAttachmentOmission)),
);

const attachmentNotice = Effect.fn("HandoffAttachments.notice")(function* (
  entries: ReadonlyArray<ThreadHandoffAttachmentOmission>,
) {
  if (entries.length === 0) return undefined;
  const digest = yield* Digest.Digest;
  const key = Hex.encode(
    yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(encodeOmissions(entries)))
      .pipe(Effect.orDie),
  );
  return {
    key,
    omitted: entries,
  } satisfies ThreadHandoffAttachmentNotice;
});

const openAttachment = Effect.fn("HandoffAttachments.open")(function* (
  file: string,
  attachment: Pick<ChatAttachment, "type" | "sizeBytes" | "mimeType">,
) {
  const fs = yield* FileSystem.FileSystem;
  const unavailable = new ThreadHandoffError({
    reason: "failed",
    message: "An attachment is no longer readable.",
  });
  const info = yield* fs.lstat(file);
  if (info.type !== "File" || Number(info.size) !== attachment.sizeBytes) return yield* unavailable;
  const handle = yield* fs.open(file);
  const actual = yield* handle.stat;
  if (
    actual.type !== "File" ||
    actual.size !== info.size ||
    actual.dev !== info.dev ||
    Option.getOrUndefined(actual.ino) !== Option.getOrUndefined(info.ino)
  )
    return yield* unavailable;
  if (attachment.type === "image") {
    const header = yield* handle.readAlloc(GUEST_UPLOAD_HEADER_BYTES, { position: 0n });
    if (
      !isProviderSendTurnSupportedImageMimeType(attachment.mimeType) ||
      Option.isNone(header) ||
      !matchesImageSignature(attachment.mimeType.toLowerCase(), header.value)
    )
      return yield* unavailable;
  }
  return handle;
});

export const inspectAttachment = (
  file: string,
  attachment: Pick<ChatAttachment, "type" | "sizeBytes" | "mimeType">,
) =>
  openAttachment(file, attachment).pipe(
    Effect.scoped,
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export const attachmentStream = (
  file: string,
  attachment: Pick<ChatAttachment, "type" | "sizeBytes" | "mimeType">,
) =>
  Stream.unwrap(
    openAttachment(file, attachment).pipe(
      Effect.map((handle) => {
        let remaining = attachment.sizeBytes;
        return Stream.fromEffectRepeat(
          Effect.suspend(() =>
            remaining === 0
              ? Cause.done()
              : handle.readAlloc(Math.min(remaining, 64 * 1024)).pipe(
                  Effect.flatMap(
                    Option.match({
                      onNone: () => Cause.done(),
                      onSome: (chunk) =>
                        Effect.sync(() => {
                          remaining -= chunk.length;
                          return chunk;
                        }),
                    }),
                  ),
                ),
          ),
        );
      }),
    ),
  );

export const plan = Effect.fn("HandoffAttachments.plan")(function* (
  attachmentsDir: string,
  attachments: ReadonlyArray<ChatAttachment>,
  supported: boolean,
  eligible?: ReadonlySet<string>,
  earlier: ReadonlyArray<Pick<ThreadHandoffAttachmentOmission, "id" | "name">> = [],
) {
  const omitted: ThreadHandoffAttachmentOmission[] = [];
  const files = new Map<string, { attachment: ChatAttachment; path: string }>();
  const seen = new Set<string>();
  let bytes = 0;
  for (const attachment of attachments) {
    const { id, name, type, sizeBytes } = attachment;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!supported) {
      omitted.push({ id, name, reason: "unsupported" });
      continue;
    }
    if (
      files.size >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
      bytes + sizeBytes > MAX_HANDOFF_BUNDLE_BYTES ||
      eligible?.has(id) === false
    ) {
      omitted.push({ id, name, reason: "limit" });
      continue;
    }
    const path =
      parseAttachmentUuid(id) === null || parseThreadSegmentFromAttachmentId(id) === "pending"
        ? null
        : resolveAttachmentPath({ attachmentsDir, attachment });
    if (
      (type !== "image" && type !== "file") ||
      sizeBytes < 1 ||
      path === null ||
      !(yield* inspectAttachment(path, attachment))
    ) {
      omitted.push({ id, name, reason: "unavailable" });
      continue;
    }
    files.set(id, { attachment, path });
    bytes += sizeBytes;
  }
  for (const { id, name } of earlier) {
    if (seen.has(id)) continue;
    seen.add(id);
    omitted.push({ id, name, reason: supported ? "limit" : "unsupported" });
  }
  return { files, notice: yield* attachmentNotice(omitted) };
});

const isResponse = Schema.is(ResponseContextRecord);
const isPreviewAnnotation = Schema.is(PreviewAnnotationContextRecord);

export const remapConversation = (
  input: OrchestratorMcpThreadImportInput,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  prefix: string,
  attachments: ReadonlyMap<string, ChatAttachment>,
): ReadonlyArray<ImportedHistory.ImportedHistoryMessage> => {
  const replies = new Map(
    input.messages.flatMap((message, index) =>
      message.role === "assistant" && message.sourceMessageId !== undefined
        ? [
            [
              message.sourceMessageId,
              ImportedHistory.importedMessageIdentity(prefix, threadId, index),
            ] as const,
          ]
        : [],
    ),
  );
  const replyTarget = (citation: ResponseContextRecord["citation"]) =>
    citation.environmentId === input.source.environmentId &&
    citation.threadId === input.source.threadId
      ? replies.get(citation.messageId)
      : undefined;
  return input.messages.map((message) => {
    const bound = new Map(
      message.attachmentIds?.flatMap((id) => {
        const attachment = attachments.get(id);
        return attachment === undefined ? [] : [[id, attachment] as const];
      }),
    );
    const boundImages = new Set<string>(
      message.context?.records.flatMap((record) =>
        record.kind === "image" &&
        "attachmentId" in record &&
        bound.get(record.attachmentId)?.type === "image"
          ? [record.contextId]
          : [],
      ),
    );
    const records = message.context?.records.flatMap<ComposerContextRecord>((record) => {
      if ((record.kind === "image" || record.kind === "file") && "attachmentId" in record) {
        const attachment = bound.get(record.attachmentId);
        if (attachment?.type !== record.kind) return [];
        const binding = {
          version: 1 as const,
          contextId: record.contextId,
          label: attachment.name,
          attachmentId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        };
        return [
          record.kind === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" },
        ];
      }
      if (isPreviewAnnotation(record) && record.screenshotContextId !== undefined) {
        if (boundImages.has(record.screenshotContextId)) return [record];
        const { screenshotContextId: _staysBehind, ...annotation } = record;
        return [annotation];
      }
      if (!isResponse(record)) return [record];
      const target = replyTarget(record.citation);
      return [
        target === undefined
          ? record
          : {
              ...record,
              itemId: target.turnItemId,
              citation: {
                ...record.citation,
                environmentId,
                threadId,
                messageId: target.messageId,
              },
            },
      ];
    });
    let text = message.text;
    for (const { citation, start, end } of collectAssistantCitations(text).toReversed()) {
      const target = replyTarget(citation);
      if (target === undefined) continue;
      text =
        text.slice(0, start) +
        serializeAssistantCitation({
          ...citation,
          threadId,
          environmentId,
          messageId: target.messageId,
        }) +
        text.slice(end);
    }
    return {
      role: message.role,
      text,
      createdAt: message.createdAt,
      attachments: Array.from(bound.values()),
      ...(records?.length ? { context: { version: 1, records } } : {}),
    };
  });
};
