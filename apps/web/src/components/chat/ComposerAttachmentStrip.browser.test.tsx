import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ComposerImageAttachment } from "../../composerDraftStore";
import { getRestingComposerImagePreviewCounts } from "../composerFooterLayout";
import { ComposerRestingImagePreviews } from "./ComposerAttachmentStrip";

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
