import type { AnimatedImageFormat } from "@t3tools/shared/animatedImage";
import { useEffect, useRef, useState } from "react";

import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";
import { animatedImageFormat, type AnimatedImageSource } from "./animatedImageProbe";

/** An image drawn smaller than this, such as an emoji, would disappear behind its badge. */
const MIN_IMAGE_SIDE_PX = 40;
const COMPACT_BELOW_SIDE_PX = 96;

/**
 * Names the format of an image that moves, over its top left corner, while the pointer is off it.
 * Goes right after the `<img>` in a positioned parent. Where a parent around the image would
 * change the layout, give the image an `anchor-name` and pass it as `anchorName`.
 */
export function AnimatedImageBadge({
  src,
  name,
  mimeType,
  external,
  anchorName,
  className,
}: AnimatedImageSource & {
  readonly anchorName?: string | undefined;
  readonly className?: string | undefined;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [badge, setBadge] = useState<{
    readonly format: AnimatedImageFormat;
    readonly compact: boolean;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the file once the browser has loaded the image and it is on screen
  useEffect(() => {
    const image = ref.current?.previousElementSibling;
    if (!(image instanceof HTMLImageElement)) return;
    let active = true;
    let unobserve: (() => void) | undefined;
    const watch = () => {
      unobserve = observeIntersection(image, (entry) => {
        if (!entry.isIntersecting) return;
        unobserve?.();
        const side = Math.min(entry.boundingClientRect.width, entry.boundingClientRect.height);
        if (side < MIN_IMAGE_SIDE_PX) return setBadge(null);
        void animatedImageFormat({ src, name, mimeType, external }).then((format) => {
          if (active) setBadge(format && { format, compact: side < COMPACT_BELOW_SIDE_PX });
        });
      });
    };
    if (image.complete && image.naturalWidth > 0) watch();
    else image.addEventListener("load", watch, { once: true });
    return () => {
      active = false;
      image.removeEventListener("load", watch);
      unobserve?.();
    };
  }, [src, name, mimeType, external]);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-animated-image-badge={badge?.format}
      style={anchorName === undefined ? undefined : { positionAnchor: anchorName }}
      className={cn(
        // Generated content stays out of copied text and thread find.
        "pointer-events-none absolute bg-black/60 font-bold leading-none! text-white transition-opacity duration-150 before:content-[attr(data-animated-image-badge)] motion-reduce:transition-none [@media(hover:hover)]:[img:hover+&]:opacity-0",
        badge?.compact
          ? // Four letters have to fit beside the remove button of a 4rem composer tile.
            "rounded-sm px-0.25 py-0.5 text-4xs tracking-tighter [--badge-inset:0.1875rem]"
          : "rounded-md px-1.5 py-1 text-2xs [--badge-inset:0.5rem]",
        // Physical left: the remove button of a small tile is on the right in every language.
        anchorName === undefined
          ? "top-(--badge-inset) left-(--badge-inset)"
          : "top-[calc(anchor(top)+var(--badge-inset))] left-[calc(anchor(left)+var(--badge-inset))] [position-visibility:anchors-visible] not-supports-[anchor-name:--image]:hidden",
        className,
        badge === null && "hidden",
      )}
    />
  );
}
