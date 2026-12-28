import { msg } from "gt-react";

import { isBroadcastMasking } from "../broadcastMask";
import { toastManager } from "../components/ui/toast";
import {
  getClientSettings,
  getClientSettingsHydrationStatusSnapshot,
  updateClientSettings,
} from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { registerCommands } from "./dispatcher";

export async function toggleBroadcastMode(): Promise<void> {
  const status = getClientSettingsHydrationStatusSnapshot();
  // Settings that cannot be read keep everything hidden, which the app shows as the mode being on.
  const shownOn = getClientSettings().broadcastMode || status === "failed" || status === "retrying";
  const saved = updateClientSettings({ broadcastMode: !shownOn });
  // Otherwise the change applies only if reading the settings works this time.
  if (status !== "ready") await saved;
  const broadcastMode = isBroadcastMasking();
  toastManager.add({
    id: "broadcast-mode",
    title: broadcastMode ? m(msg("Broadcast mode on")) : m(msg("Broadcast mode off")),
    timeout: 1500,
  });
}

/** Ahead of focused widgets: hiding details cannot wait for the terminal to give up the key. */
export function registerBroadcastModeCommand(view: Window = window): () => void {
  return registerCommands(
    {
      "broadcastMode.toggle": (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void toggleBroadcastMode();
      },
    },
    { view, capture: true },
  );
}
