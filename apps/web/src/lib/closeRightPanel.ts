import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { floatDeviceSurface } from "../components/preview/agentOpenedPreviews";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { type RightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment } from "../state/device";

/** Closes the thread's panel, floating the browser or device that `activeSurface` shows. */
export function closeRightPanel(
  threadRef: ScopedThreadRef,
  activeSurface: RightPanelSurface | null,
): void {
  if (activeSurface?.kind === "preview" && activeSurface.resourceId) {
    usePreviewMiniPlayerStore
      .getState()
      .open(threadRef, browserMiniPlayerSource(activeSurface.resourceId));
  } else if (activeSurface?.kind === "device" && activeSurface.target) {
    const state = appAtomRegistry.get(
      deviceEnvironment.state({ environmentId: threadRef.environmentId, input: {} }),
    );
    floatDeviceSurface(
      threadRef,
      { kind: "device", ...activeSurface.target },
      AsyncResult.getOrElse(state, () => null),
    );
  }
  const panels = useRightPanelStore.getState();
  panels.setMaximized(threadRef, false);
  panels.close(threadRef);
}
