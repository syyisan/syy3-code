import type { ScopedThreadRef } from "@t3tools/contracts";

import { lazyPanel } from "~/lib/lazyPanel";
import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";
import { RenderErrorBoundary } from "../RenderErrorBoundary";

const ThreadPreviewMiniPlayer = lazyPanel(async () => ({
  default: (await import("./ThreadPreviewMiniPlayer")).ThreadPreviewMiniPlayer,
}));
export const preloadThreadPreviewMiniPlayer = ThreadPreviewMiniPlayer.preload;

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
}

export function ThreadPreviewMiniPlayerHost({ threadRef, miniPlayer }: Props) {
  return (
    <RenderErrorBoundary fallback={null}>
      <ThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
    </RenderErrorBoundary>
  );
}
