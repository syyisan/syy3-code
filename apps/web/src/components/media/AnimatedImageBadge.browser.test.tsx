import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render, type Screen } from "../../../test/render";
import { HostImageUrlContext } from "../chat/hostImageUrl";
import { ComposerAttachmentMediaRow } from "../chat/ComposerAttachmentStrip";
import { GuestMessageAttachments } from "../chat/GuestMessageAttachments";
import ChatMarkdown from "../ChatMarkdown";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

/** A solid GIF. A clear code after every two pixels keeps the codes three bits wide. */
function gifFile(name: string, { width = 200, height = 120, frames = 2 } = {}) {
  const u16 = (value: number) => [value & 255, value >> 8];
  const bits: number[] = [];
  const emit = (code: number) => bits.push(code & 1, (code >> 1) & 1, (code >> 2) & 1);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (pixel % 2 === 0) emit(4);
    emit(1);
  }
  emit(5);
  const data = Array.from({ length: Math.ceil(bits.length / 8) }, (_, index) =>
    bits.slice(index * 8, index * 8 + 8).reduce((byte, bit, place) => byte | (bit << place), 0),
  );
  const blocks: number[] = [];
  for (let start = 0; start < data.length; start += 255) {
    const block = data.slice(start, start + 255);
    blocks.push(block.length, ...block);
  }
  const frame = [
    // A graphic control, the image descriptor, then the pixels.
    0x21,
    0xf9,
    4,
    0,
    20,
    0,
    0,
    0,
    0x2c,
    0,
    0,
    0,
    0,
    ...u16(width),
    ...u16(height),
    0,
    2,
    ...blocks,
    0,
  ];
  const palette = [255, 255, 255, 59, 130, 246, 0, 0, 0, 0, 0, 0];
  const bytes = [
    ...new TextEncoder().encode("GIF89a"),
    ...u16(width),
    ...u16(height),
    0x81,
    0,
    0,
    ...palette,
    ...Array.from({ length: frames }, () => frame).flat(),
    0x3b,
  ];
  return new File([Uint8Array.from(bytes)], name, { type: "image/gif" });
}

function objectUrl(file: File) {
  const url = URL.createObjectURL(file);
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

const badges = (screen: Screen) =>
  [...screen.container.querySelectorAll<HTMLElement>("[data-animated-image-badge]")].filter(
    (badge) => badge.checkVisibility(),
  );

const guestImage = (id: string) =>
  ({ type: "image", id, name: `${id}.gif`, mimeType: "image/gif", sizeBytes: 1 }) as const;

it("names a moving image's format until the pointer is on it, and lets clicks through", async () => {
  using moving = objectUrl(gifFile("moving.gif"));
  using still = objectUrl(gifFile("still.gif", { frames: 1 }));
  const onOpenImage = vi.fn();
  await using screen = await render(
    <GuestMessageAttachments
      attachments={[guestImage("still"), guestImage("moving")]}
      imageUrl={({ id }) => (id === "moving" ? moving.url : still.url)}
      onOpenImage={onOpenImage}
    />,
  );
  await vi.waitFor(() => expect(badges(screen)).toHaveLength(1));
  const badge = badges(screen)[0]!;
  const button = screen.getByRole("button", { name: "Preview moving.gif" });
  expect(button.element().contains(badge)).toBe(true);
  expect(getComputedStyle(badge, "::before").content).toBe('"GIF"');
  expect(getComputedStyle(badge).opacity).toBe("1");

  await userEvent.hover(button);
  await vi.waitFor(() => expect(getComputedStyle(badge).opacity).toBe("0"));
  await userEvent.unhover(button);
  await vi.waitFor(() => expect(getComputedStyle(badge).opacity).toBe("1"));

  const { left, top } = badge.getBoundingClientRect();
  expect(document.elementFromPoint(left + 4, top + 4)?.tagName).toBe("IMG");
  await userEvent.click(button, { position: { x: 8, y: 8 } });
  expect(onOpenImage).toHaveBeenCalledTimes(1);
});

it("sits on a Markdown image's corner without moving the text, and skips a tiny image", async () => {
  using image = objectUrl(gifFile("moving.gif"));
  const markdown = (text: string) => (
    <HostImageUrlContext value={() => image.url}>
      <ChatMarkdown text={text} cwd="/repo" />
    </HostImageUrlContext>
  );
  await using screen = await render(
    markdown('Before ![big](/repo/a.gif) after\n\n<img src="/repo/a.gif" alt="tiny" width="20">'),
  );
  await vi.waitFor(() => expect(badges(screen)).toHaveLength(1));
  const badge = badges(screen)[0]!;
  const big = screen.getByRole("button", { name: "Preview big" }).element();
  const corner = big.getBoundingClientRect();
  const box = badge.getBoundingClientRect();
  expect([box.left - corner.left, box.top - corner.top]).toEqual([8, 8]);
  expect(screen.container.textContent).not.toContain("GIF");

  const heightWithBadge = screen.container.getBoundingClientRect().height;
  badge.remove();
  expect(screen.container.getBoundingClientRect().height).toBe(heightWithBadge);
});

it("keeps clear of a composer tile's buttons and warning", async () => {
  const file = gifFile("moving.gif");
  using preview = objectUrl(file);
  const images = ["a", "b"].map((id) => ({
    type: "image" as const,
    id,
    name: `${id}.gif`,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: preview.url,
    file,
  }));
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={images}
      expandedImages={images}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={["b"]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment-1")}
      attachmentDraftTarget={{
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      }}
      canOperateThread
      onExpandImage={vi.fn()}
      onCopySnapshot={vi.fn()}
      onSaveImageEdit={vi.fn()}
      onFileOpen={vi.fn()}
      onRemoveImage={vi.fn()}
      onRemoveFile={vi.fn()}
    />,
  );
  await vi.waitFor(() => expect(badges(screen)).toHaveLength(2));
  const others = [
    ...screen.getByRole("button", { name: /^Remove/ }).elements(),
    screen.getByRole("img", { name: "Draft attachment may not persist" }).element(),
  ].map((element) => element.getBoundingClientRect());
  for (const badge of badges(screen)) {
    // The longest format name has to fit as well.
    badge.dataset.animatedImageBadge = "WEBP";
    const box = badge.getBoundingClientRect();
    for (const other of others) {
      const apart =
        box.right <= other.left ||
        other.right <= box.left ||
        box.bottom <= other.top ||
        other.bottom <= box.top;
      expect(apart, JSON.stringify([box, other])).toBe(true);
    }
  }
});
