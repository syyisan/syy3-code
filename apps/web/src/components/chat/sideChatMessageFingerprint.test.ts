import { ChatAttachmentId, ComposerContextId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { fingerprintSideChatMessage } from "./sideChatMessageFingerprint";

function message(uploadId: string) {
  const attachment = {
    id: ChatAttachmentId.make(uploadId),
    type: "image",
    name: "preview.png",
    mimeType: "image/png",
    sizeBytes: 3,
  } as const;
  return {
    text: "Review this",
    attachments: [attachment],
    context: {
      version: 1,
      records: [
        {
          kind: "image",
          version: 1,
          contextId: ComposerContextId.make("image-draft-id"),
          label: attachment.name,
          attachmentId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    },
  } as const;
}

it("identifies the same attachment after re-upload and distinguishes edits and missing bytes", async () => {
  const file = new Blob(["abc"]);
  const first = await fingerprintSideChatMessage(message("first-upload"), [file]);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  const retry = message("new-upload");
  expect(await fingerprintSideChatMessage(retry, [new Blob(["abc"])])).toBe(first);
  expect(await fingerprintSideChatMessage(retry, [new Blob(["xyz"])])).not.toBe(first);
  expect(
    await fingerprintSideChatMessage({ ...retry, text: "Different question" }, [file]),
  ).not.toBe(first);
  expect(await fingerprintSideChatMessage(retry, [null])).toBeNull();
});
