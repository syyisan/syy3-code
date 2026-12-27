import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type ThreadHandoffAttachmentNotice,
  type ThreadHandoffAttachmentOmission,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { parseAttachmentUuid, resolveAttachmentPath } from "../../attachmentStore.ts";
import { GUEST_UPLOAD_HEADER_BYTES, matchesImageSignature } from "../../guest/guestAttachments.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

export const attachmentNotice = Effect.fn("HandoffAttachments.notice")(function* (
  entries: ReadonlyArray<ThreadHandoffAttachmentOmission>,
) {
  if (entries.length === 0) return undefined;
  const digest = yield* Digest.Digest;
  const key = Hex.encode(
    yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(entries)))
      .pipe(Effect.orDie),
  );
  return {
    key,
    omitted: entries,
  } satisfies ThreadHandoffAttachmentNotice;
});

export const inspectAttachment = Effect.fn("HandoffAttachments.inspect")(
  function* (file: string, attachment: Pick<ChatAttachment, "type" | "sizeBytes" | "mimeType">) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.lstat(file);
    if (info.type !== "File" || Number(info.size) !== attachment.sizeBytes) return false;
    if (attachment.type !== "image") return true;
    if (!isProviderSendTurnSupportedImageMimeType(attachment.mimeType)) return false;
    const handle = yield* fs.open(file);
    const header = yield* handle.readAlloc(GUEST_UPLOAD_HEADER_BYTES);
    return (
      Option.isSome(header) &&
      matchesImageSignature(attachment.mimeType.toLowerCase(), header.value)
    );
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export const plan = Effect.fn("HandoffAttachments.plan")(function* (
  attachmentsDir: string,
  attachments: ReadonlyArray<ChatAttachment>,
  supported: boolean,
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
      bytes + sizeBytes > MAX_HANDOFF_BUNDLE_BYTES
    ) {
      omitted.push({ id, name, reason: "limit" });
      continue;
    }
    const path =
      parseAttachmentUuid(id) === null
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
  return { files, notice: yield* attachmentNotice(omitted) };
});
