import { type ChatFileAttachment, type ChatImageAttachment } from "../../types";
import type { ComposerContextRecord, KnownComposerContextRecord } from "@t3tools/contracts";
import { linkPastedSecretReferences } from "@t3tools/client-runtime/secret-request";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord } from "~/lib/composerContextRecords";
import { type MarkdownExtensions, wordsHast } from "~/markdown/wordsHast";
import { placedContextImageIds } from "./markdownContextImages";

export const USER_MESSAGE_MARKDOWN: MarkdownExtensions = {
  userMessage: true,
  leadingWhitespace: true,
};

// Drawn inside the media so dark screenshots keep an edge on the dark background.
export const MEDIA_EDGE_CLASS_NAME =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = m,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
}

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
export const LONE_IMAGE_MIN_SIDE_PX = 24;

/** A lone image's frame in a wide column: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: { width: number; height: number }) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** Styles an image to `loneImageFrameSize`; a narrower column shrinks it through its aspect ratio. */
export function messageImageFrameStyle(natural: { width: number; height: number }) {
  const { width, height } = loneImageFrameSize(natural);
  return {
    width,
    aspectRatio: `${width} / ${height}`,
    minHeight: Math.min(LONE_IMAGE_MIN_SIDE_PX, height),
  };
}

/**
 * The attachments that show as pictures inside the message's text, by the context id of the
 * reference that shows them. Annotation screenshots and snapshots keep their own presentations.
 */
export function resolveInlineMessageImages(input: {
  text: string;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  images: ReadonlyArray<ChatImageAttachment>;
}): ReadonlyMap<string, ChatImageAttachment> {
  const inline = new Map<string, ChatImageAttachment>();
  if (input.images.length === 0 || input.recordsById.size === 0) return inline;
  if (!input.text.includes("t3-context://v1/image/")) return inline;
  // The same parse as the message's body, which marks the references it can show as pictures.
  const tree = wordsHast(linkPastedSecretReferences(input.text).text, {
    math: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: USER_MESSAGE_MARKDOWN,
  });
  const shown = new Set<string>();
  for (const contextId of placedContextImageIds(tree)) {
    const record = asKnownContextRecord(input.recordsById.get(contextId));
    if (record?.kind !== "image" || shown.has(record.attachmentId)) continue;
    const image = input.images.find((candidate) => candidate.id === record.attachmentId);
    if (!image || image.source?.kind === "snap-shot") continue;
    shown.add(image.id);
    inline.set(contextId, image);
  }
  return inline;
}

/** An annotation owns only the screenshot its record names; messages from before structured context matched by file name. */
export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  legacy: boolean;
}): ChatImageAttachment | null {
  if (input.record.screenshotContextId) {
    const screenshotRecord = asKnownContextRecord(
      input.recordsById.get(input.record.screenshotContextId),
    );
    return screenshotRecord?.kind === "image"
      ? (input.userImages.find((image) => image.id === screenshotRecord.attachmentId) ?? null)
      : null;
  }
  if (!input.legacy) return null;
  return (
    input.userImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ?? null
  );
}
