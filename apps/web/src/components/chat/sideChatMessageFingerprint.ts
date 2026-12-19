import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";

export async function fingerprintSideChatMessage(
  message: Pick<StartThreadTurnInput["message"], "text" | "attachments" | "context">,
  files: ReadonlyArray<Blob | null>,
): Promise<string | null> {
  if (files.length !== message.attachments.length) return null;
  const attachments = [];
  try {
    for (const [index, attachment] of message.attachments.entries()) {
      const file = files[index];
      if (!file) return null;
      const hash = sha256.create();
      await file.stream().pipeTo(new WritableStream({ write: (chunk) => void hash.update(chunk) }));
      attachments.push([
        attachment.type,
        attachment.name,
        attachment.mimeType,
        attachment.sizeBytes,
        "source" in attachment ? attachment.source : null,
        bytesToHex(hash.digest()),
      ]);
    }
    // Upload ids can change between sends, including those in the context's attachment records.
    const context = remapComposerContextAttachments(
      message.context,
      message.attachments,
      message.attachments.map((_, index) => ({ id: String(index) })),
    );
    return bytesToHex(sha256(utf8ToBytes(JSON.stringify([message.text, attachments, context]))));
  } catch {
    return null;
  }
}
