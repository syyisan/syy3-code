import { msg } from "gt-react";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { requestConfirmDialog } from "~/confirmDialog";

const pendingConfirmations = new Map<Window, number>();

/** Whether a terminal-close action is waiting on settings or user confirmation. */
export function isTerminalCloseConfirmPending(view: Window): boolean {
  return pendingConfirmations.has(view);
}

export async function confirmTerminalClose(
  labels: readonly [string, ...string[]],
  view: Window,
): Promise<boolean> {
  pendingConfirmations.set(view, (pendingConfirmations.get(view) ?? 0) + 1);
  try {
    let shouldConfirm = true;
    try {
      await ensureClientSettingsHydrated();
      shouldConfirm = getClientSettings().confirmTerminalClose;
    } catch {
      // If saved settings cannot be read, keep the destructive confirmation.
    }
    if (view.closed) return false;
    if (!shouldConfirm) return true;
    return (
      (await requestConfirmDialog(
        labels.length === 1
          ? [
              m(msg('Close terminal "{label}"?', { label: labels[0] })),
              m(msg("This stops the running process and clears its history.")),
            ].join("\n")
          : [
              m(
                msg("Close {count, plural, one {{count} terminal} other {{count} terminals}}?", {
                  count: labels.length,
                }),
              ),
              m(
                msg("This stops their running processes and clears their histories: {labels}.", {
                  labels: labels.map((label) => `"${label}"`).join(", "),
                }),
              ),
            ].join("\n"),
        { variant: "destructive" },
        view,
      )) ?? false
    );
  } catch {
    return false;
  } finally {
    const remaining = pendingConfirmations.get(view)! - 1;
    if (remaining === 0) pendingConfirmations.delete(view);
    else pendingConfirmations.set(view, remaining);
  }
}
