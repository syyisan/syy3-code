import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ComponentProps } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { openExternalOrToast } from "~/lib/openExternalOrToast";

import { canOpenLinksInApp, resolveLinkTarget } from "./browserLinkTarget";
import { useOpenLink } from "./useOpenLink";

/** An outside link that follows "Open links in". Links the app does not take stay native. */
export function WebLink({
  href,
  threadRef,
  onClick,
  ...props
}: Omit<ComponentProps<"a">, "href" | "target" | "rel"> & {
  readonly href: string;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const openLink = useOpenLink(threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const preference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      {...props}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        const canOpenInApp = canOpenLinksInApp(threadRef);
        if (resolveLinkTarget({ url: href, event, preference, canOpenInApp }) !== "app") return;
        event.preventDefault();
        void openExternalOrToast(href, { open: () => openLink(href, { event }) });
      }}
    />
  );
}
