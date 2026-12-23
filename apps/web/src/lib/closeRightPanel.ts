import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { closeThreadDevTools } from "../browser/desktopTabLifetime";
import {
  floatPanelSurfaceOnClose,
  panelSurfaceMiniPlayerSource,
} from "../components/preview/agentOpenedPreviews";
import { getClientSettings } from "../hooks/useSettings";
import { readThreadPreviewState } from "../previewStateStore";
import { type RightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment } from "../state/device";

/**
 * Closes the thread's panel and its tabs' DevTools, floating the browser or device that
 * `activeSurface` shows when Auto-show floating preview is on.
 */
export function closeRightPanel(
  threadRef: ScopedThreadRef,
  activeSurface: RightPanelSurface | null,
): void {
  const source = panelSurfaceMiniPlayerSource(activeSurface);
  if (source) {
    const deviceState = appAtomRegistry.get(
      deviceEnvironment.state({ environmentId: threadRef.environmentId, input: {} }),
    );
    floatPanelSurfaceOnClose(threadRef, source, {
      autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      previewState: readThreadPreviewState(threadRef),
      deviceState: AsyncResult.getOrElse(deviceState, () => null),
    });
  }
  closeThreadDevTools(threadRef);
  const panels = useRightPanelStore.getState();
  panels.setMaximized(threadRef, false);
  panels.close(threadRef);
}
