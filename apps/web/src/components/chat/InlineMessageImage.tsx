import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import type { ChatImageAttachment } from "../../types";
import { AnimatedImageBadge } from "../media/AnimatedImageBadge";
import { AttachmentImage } from "../media/AttachmentImage";
import { MEDIA_EDGE_CLASS_NAME, messageImageFrameStyle } from "./TimelineUserMessageRow.logic";

interface Size {
  readonly width: number;
  readonly height: number;
}

// Rows unmount as they scroll away, and a sent message's image changes its URL. Remembering the
// size keeps the text below an image still both times, also where no host reports it.
const MAX_REMEMBERED_SIZES = 500;
const rememberedSizes = new Map<string, Size>();

function rememberSize(contextId: string, size: Size) {
  rememberedSizes.delete(contextId);
  rememberedSizes.set(contextId, size);
  if (rememberedSizes.size <= MAX_REMEMBERED_SIZES) return;
  for (const oldest of rememberedSizes.keys()) {
    rememberedSizes.delete(oldest);
    break;
  }
}

/** An image where a sent message's text names it. Sits in a `<p>`, so it holds phrasing content only. */
export function InlineMessageImage(props: {
  readonly contextId: string;
  readonly image: ChatImageAttachment;
  readonly environmentId: EnvironmentId;
  /** Null for an image this client still holds itself. */
  readonly resource: AssetResource | null;
  readonly copyMarkdown: string;
  /** The reference's chip, for an image that cannot be shown. */
  readonly fallback: ReactNode;
  readonly onExpand: () => void;
}) {
  const { contextId, image } = props;
  const gt = useGT();
  const asset = useAssetUrlState(props.environmentId, props.resource);
  const [measured, setMeasured] = useState(() => rememberedSizes.get(contextId) ?? null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = image.previewUrl;

  if (src === undefined ? asset._tag === "Failure" : src === failedSrc) return props.fallback;

  const measure = (element: HTMLImageElement | null) => {
    if (!element?.complete || element.naturalWidth <= 0 || element.naturalHeight <= 0) return;
    const size = { width: element.naturalWidth, height: element.naturalHeight };
    if (measured?.width === size.width && measured.height === size.height) return;
    rememberSize(contextId, size);
    setMeasured(size);
  };
  const size = measured ?? (asset._tag === "Success" ? asset.imageDimensions : undefined);
  const frame = size && size.width > 0 && size.height > 0 ? messageImageFrameStyle(size) : null;

  return (
    <span
      data-thread-find-ignore
      data-message-image={image.name}
      data-markdown-copy={props.copyMarkdown}
      className={cn(
        MEDIA_EDGE_CLASS_NAME,
        "block max-w-full overflow-hidden rounded-xl bg-background/70",
      )}
    >
      {src === undefined ? (
        <span
          className={cn("block max-w-full", !frame && "h-48 w-64")}
          style={frame ?? undefined}
        />
      ) : (
        <button
          type="button"
          className="relative block max-w-full cursor-zoom-in"
          aria-label={gt("Preview {label}", { label: image.name })}
          onClick={props.onExpand}
        >
          <AttachmentImage
            ref={measure}
            name={image.name}
            mimeType={image.mimeType}
            src={src}
            alt={image.name}
            decoding="async"
            loading="lazy"
            onLoad={(event) => measure(event.currentTarget)}
            onError={() => setFailedSrc(src)}
            className={cn(
              "block max-w-full transform-gpu object-contain",
              frame ? "h-auto" : "h-48 w-auto min-w-24",
            )}
            style={frame ?? undefined}
          />
          <AnimatedImageBadge src={src} name={image.name} mimeType={image.mimeType} />
        </button>
      )}
    </span>
  );
}
