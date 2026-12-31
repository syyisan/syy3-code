import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { DraftId, type ComposerImageAttachment } from "../../composerDraftStore";
import { getRestingComposerImagePreviewCounts } from "../composerFooterLayout";
import {
  ComposerAttachmentMediaRow,
  ComposerRestingImagePreviews,
} from "./ComposerAttachmentStrip";

const visibleLimit = getRestingComposerImagePreviewCounts(Number.MAX_SAFE_INTEGER).visibleCount;

it.each([
  { overflow: 1, label: "Show 1 more image attachment" },
  { overflow: 2, label: "Show 2 more image attachments" },
])("names the button for $overflow hidden images", async ({ overflow, label }) => {
  const images = Array.from({ length: visibleLimit + overflow }, (_, index) => {
    const file = new File([], `image-${index}.png`, { type: "image/png" });
    return {
      type: "image",
      id: `image-${index}`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: "",
      file,
    } satisfies ComposerImageAttachment;
  });
  await using _screen = await render(
    <ComposerRestingImagePreviews
      images={images}
      allImages={images}
      resolvedTheme="light"
      onCopySnapshot={vi.fn()}
      onSaveImageEdit={vi.fn()}
      onExpandImage={vi.fn()}
      onShowMore={vi.fn()}
    />,
  );

  await expect.element(page.getByRole("button", { name: label, exact: true })).toBeVisible();
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});
