import type { ScopedThreadRef } from "@t3tools/contracts";
import { WebLink } from "~/browser/WebLink";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { PullRequestGlyph } from "./pullRequestIcons";

export function PullRequestsUnavailableState({
  icon,
  title,
  error,
  onRetry,
  refreshing = false,
  host,
}: {
  icon?: ReactNode;
  title?: string;
  error: string;
  onRetry?: () => void;
  refreshing?: boolean;
  host?: {
    readonly url: string;
    readonly openLabel: string;
    readonly threadRef: ScopedThreadRef | null;
  };
}) {
  const gt = useGT();
  return (
    <Empty className="scrollbar-gutter-both min-h-0 justify-center-safe overflow-y-auto [&>*]:shrink-0">
      <EmptyMedia variant="icon">{icon ?? <PullRequestGlyph.pullRequest />}</EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title ?? gt("Could not load pull requests")}</EmptyTitle>
        <EmptyDescription>{error}</EmptyDescription>
      </EmptyHeader>
      {onRetry || host ? (
        <div className="flex flex-wrap justify-center gap-2">
          {onRetry ? (
            <Button
              size="sm"
              variant="outline"
              onClick={onRetry}
              disabled={refreshing}
              aria-busy={refreshing}
            >
              <RefreshIcon size="sm" refreshing={refreshing} />
              <T>Retry</T>
            </Button>
          ) : null}
          {host ? (
            <Button
              size="sm"
              variant="outline"
              render={<WebLink href={host.url} threadRef={host.threadRef} />}
            >
              <ExternalLinkIcon aria-hidden className="size-3.5" />
              {host.openLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Empty>
  );
}
