import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { registerCommands } from "./dispatcher";

export function toggleBroadcastMode(): void {
  const broadcastMode = !getClientSettings().broadcastMode;
  updateClientSettings({ broadcastMode });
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
        if (!event.repeat) toggleBroadcastMode();
      },
    },
    { view, capture: true },
  );
}
