import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { ensureLocalApi } from "~/localApi";

/**
 * Opens a link from a click handler. When that fails, as with a blocked pop-up, a toast says so
 * and offers the address to copy.
 */
export async function openExternalOrToast(
  url: string,
  {
    signIn = false,
    open = () => ensureLocalApi().shell.openExternal(url),
  }: { readonly signIn?: boolean; readonly open?: () => Promise<void> } = {},
): Promise<void> {
  try {
    await open();
  } catch {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: signIn
          ? m(msg("Could not open the sign-in page. Copy the link and open it in your browser."))
          : m(msg("Could not open the link")),
        description: url,
      }),
    );
  }
}
