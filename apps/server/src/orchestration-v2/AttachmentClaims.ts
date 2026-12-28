import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isSvgAttachment } from "@t3tools/shared/image";

import { isNoSpaceError, reserveLargeFileSpace } from "../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const validateAttachmentLimits = Effect.fn("AttachmentClaims.validateAttachmentLimits")(
  function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error) return yield* new AttachmentClaimError({ message: error });
  },
);

export interface ClaimedAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly claimedPaths: ReadonlyArray<string>;
}

export function attachmentIsPendingUpload(attachment: ChatAttachment): boolean {
  return parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;
}

/** Remove partial claims only before dispatch, or after proving they were not accepted. */
export const releaseClaimedAttachments = Effect.fn("AttachmentClaims.releaseClaimedAttachments")(
  function* (claimedPaths: ReadonlyArray<string>) {
    if (claimedPaths.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(
      claimedPaths,
      (path) =>
        fileSystem
          .remove(path)
          .pipe(
            Effect.ignore,
            Effect.andThen(fileSystem.remove(`${path}.txt`, { force: true }).pipe(Effect.ignore)),
          ),
      {
        concurrency: 1,
        discard: true,
      },
    ).pipe(Effect.uninterruptible);
  },
);

const noSpaceError = (attachment: ChatAttachment, cause?: unknown) =>
  new AttachmentClaimError({
    message: `Attachment '${attachment.name}' cannot be sent: not enough disk space.`,
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * An older client drops the size field it does not know and sends a stored large file back held
 * at the usual cap, so that exact size is read from the file instead.
 */
const withStoredSize = Effect.fn("AttachmentClaims.withStoredSize")(function* (
  attachmentsDir: string,
  attachment: ChatAttachment,
) {
  if (attachment.type !== "file" || attachment.sizeBytes !== PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
    return attachment;
  }
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  if (path === null) return attachment;
  const fileSystem = yield* FileSystem.FileSystem;
  const sizeBytes = yield* fileSystem.stat(path).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => attachment.sizeBytes),
  );
  return sizeBytes > attachment.sizeBytes && sizeBytes <= PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES
    ? { ...attachment, sizeBytes }
    : attachment;
});

/** Copies preserve the pending retry source after failed bootstrap; the pending sweep reclaims it. */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: {
    readonly threadId: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly reserve?: (
      finalIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, AttachmentClaimError>;
  }) {
    yield* validateAttachmentLimits(input.attachments);
    if (
      new Set(input.attachments.map((attachment) => attachment.id)).size !==
      input.attachments.length
    ) {
      return yield* new AttachmentClaimError({
        message: "Duplicate attachment ids are not allowed.",
      });
    }
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    // Every copy is checked before the first one starts, and holds its room until all are done.
    const largeCopies = input.attachments.filter(
      (attachment) =>
        attachmentIsPendingUpload(attachment) &&
        attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );
    if (
      largeCopies.length > 0 &&
      !(yield* reserveLargeFileSpace(
        serverConfig.attachmentsDir,
        largeCopies.reduce((total, attachment) => total + attachment.sizeBytes, 0),
      ))
    ) {
      return yield* noSpaceError(largeCopies[0]!);
    }
    const claimedPaths: string[] = [];
    const documents = yield* DocumentText.DocumentText;
    const pending = new Map(
      input.attachments.filter(attachmentIsPendingUpload).map((attachment) => [
        attachment.id,
        planAttachmentClaim({
          attachmentsDir: serverConfig.attachmentsDir,
          threadId: input.threadId,
          attachmentId: attachment.id,
        }),
      ]),
    );
    if (input.reserve !== undefined) {
      const finalIds = [];
      for (const [id, claim] of pending) {
        if (!claim.ok) {
          return yield* new AttachmentClaimError({
            message: `Cannot claim attachment '${id}': ${claim.reason}.`,
          });
        }
        finalIds.push(claim.finalId);
      }
      yield* input.reserve(finalIds);
    }
    const attachments = yield* Effect.forEach(
      input.attachments,
      (attachment) =>
        Effect.gen(function* () {
          const claim = pending.get(attachment.id);
          if (claim === undefined) {
            return yield* withStoredSize(serverConfig.attachmentsDir, attachment);
          }
          if (!claim.ok) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: ${claim.reason}.`,
            });
          }
          const info = yield* fileSystem.stat(claim.currentPath).pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaimError({
                  message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
                  cause,
                }),
            ),
          );
          if (Number(info.size) !== attachment.sizeBytes) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: stored size does not match.`,
            });
          }
          const normalized: ChatAttachment = {
            ...attachment,
            id: ChatAttachmentId.make(claim.finalId),
            name:
              attachment.type === "file" &&
              isSvgAttachment(attachment) &&
              !/\.svg$/i.test(attachment.name)
                ? `${attachment.name}.svg`
                : attachment.name,
            mimeType: attachment.mimeType.toLowerCase(),
          };
          const expectedPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: normalized,
          });
          if (expectedPath !== claim.finalPath) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: attachment type does not match the upload.`,
            });
          }
          // Copies isolate edits from the retry source. Keep the uncancellable copy and rollback registration
          // uninterruptible so cleanup always sees completed writes.
          yield* fileSystem.copyFile(claim.currentPath, claim.finalPath).pipe(
            Effect.mapError((cause) =>
              // Agents cannot send past the usual cap, so the text they read stays the same.
              attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES && isNoSpaceError(cause)
                ? noSpaceError(attachment, cause)
                : new AttachmentClaimError({
                    message: `Failed to claim attachment '${attachment.name}' for this thread.`,
                    cause,
                  }),
            ),
            Effect.andThen(Effect.sync(() => claimedPaths.push(claim.finalPath))),
            Effect.uninterruptible,
          );
          const sidecar = `${claim.currentPath}.txt`;
          if (yield* fileSystem.exists(sidecar).pipe(Effect.orElseSucceed(() => false))) {
            yield* fileSystem.copyFile(sidecar, `${claim.finalPath}.txt`).pipe(
              Effect.andThen(Effect.sync(() => claimedPaths.push(`${claim.finalPath}.txt`))),
              Effect.onError(() =>
                fileSystem.remove(`${claim.finalPath}.txt`, { force: true }).pipe(Effect.ignore),
              ),
              Effect.uninterruptible,
              Effect.ignore,
            );
          } else {
            const extracted = yield* documents.ensure(claim.finalPath);
            if (extracted) claimedPaths.push(extracted);
          }
          return normalized;
        }),
      { concurrency: 1 },
    ).pipe(Effect.onError(() => releaseClaimedAttachments(claimedPaths)));
    return { attachments, claimedPaths } satisfies ClaimedAttachments;
  },
  Effect.scoped,
);
