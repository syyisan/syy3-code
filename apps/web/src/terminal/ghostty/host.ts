import type { GhosttyHost } from "@t3tools/terminal-ghostty/host";
import { msg } from "gt-react";

import { isMonospaceFamily } from "../../appearanceFonts";
import { isBroadcastMasking, subscribeBroadcastMask } from "../../broadcastMask";
import { m } from "../../i18n/messages";
import { subscribeI18n } from "../../i18n/runtime";
import { observeResize } from "../../lib/observeResize";
import { isPressMove } from "../../lib/pressPointer";
import { SELECTION_MULTI_CLICK_INTERVAL_MS } from "../../lib/selectionActions";
import { maskGhosttySnapshot } from "./broadcast";

/** The web app's translations, resize batching, font probe and broadcast mask, for every surface. */
export const webGhosttyHost: GhosttyHost = {
  observeResize: (element, callback) => observeResize(element, () => callback()),
  isMonospaceFamily,
  labels: () => ({ input: m(msg("Terminal input")), scrollback: m(msg("Terminal scrollback")) }),
  subscribeLabels: subscribeI18n,
  selectionMultiClickIntervalMs: SELECTION_MULTI_CLICK_INTERVAL_MS,
  primaryPasteEnabled: () => window.desktopBridge?.getPrimaryPasteEnabled?.() !== false,
  isPressMove,
  maskSnapshot: (snapshot, core) =>
    isBroadcastMasking() ? maskGhosttySnapshot(snapshot, core) : snapshot,
  subscribeMask: subscribeBroadcastMask,
};
