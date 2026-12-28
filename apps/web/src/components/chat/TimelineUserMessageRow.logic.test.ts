import { expect, it } from "vite-plus/test";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts";
import type { ChatImageAttachment } from "../../types";
import { loneImageFrameSize, resolveInlineMessageImages } from "./TimelineUserMessageRow.logic";

it.each([
  ["a screenshot", { width: 1920, height: 1080 }, { width: (192 * 1920) / 1080, height: 192 }],
  ["a small image", { width: 100, height: 40 }, { width: 100, height: 40 }],
  ["a tall sliver", { width: 40, height: 4000 }, { width: 24, height: 192 }],
  ["a thin small image", { width: 4, height: 100 }, { width: 4, height: 100 }],
])("frames %s", (_name, natural, frame) => {
  expect(loneImageFrameSize(natural)).toEqual(frame);
});

it("shows an attachment once, and leaves snapshots and unknown references as chips", () => {
  const images = ["shot", "snap"].map(
    (id) =>
      ({
        type: "image",
        id,
        name: `${id}.png`,
        mimeType: "image/png",
        sizeBytes: 1,
        ...(id === "snap" ? { source: { kind: "snap-shot" } } : {}),
      }) as ChatImageAttachment,
  );
  const records = [
    ["first", "shot"],
    ["second", "shot"],
    ["snapped", "snap"],
    ["gone", "missing"],
  ].map(([contextId, attachmentId]): ComposerContextRecord => ({
    version: 1,
    kind: "image",
    contextId: ComposerContextId.make(contextId!),
    label: contextId!,
    attachmentId: attachmentId!,
    name: contextId!,
    mimeType: "image/png",
    sizeBytes: 1,
  }));
  const text = records
    .map((record) => `see ![x](t3-context://v1/image/${record.contextId})`)
    .join("\n");
  const inline = resolveInlineMessageImages({
    text,
    images,
    recordsById: new Map(records.map((record) => [record.contextId, record])),
  });
  expect([...inline].map(([contextId, image]) => [contextId, image.id])).toEqual([
    ["first", "shot"],
  ]);
});
