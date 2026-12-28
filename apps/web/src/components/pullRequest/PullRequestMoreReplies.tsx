import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { WebLink } from "~/browser/WebLink";
import type { PullRequestReplyAvailability } from "./pullRequestDetail.logic";
import { useFormattingLocale } from "~/i18n/I18nProvider";

export function PullRequestMoreReplies({
  moreReplies,
  hasMoreReplies,
  url,
  threadRef,
}: PullRequestReplyAvailability & { threadRef: ScopedThreadRef | null }) {
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const gt = useGT();
  if (!hasMoreReplies) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-2 py-1 text-xs text-muted-foreground">
      <span>
        {moreReplies > 0
          ? gt("{count, plural, one {{formatted} more reply} other {{formatted} more replies}}", {
              count: moreReplies,
              formatted: formatCount(moreReplies),
            })
          : gt("More replies")}
      </span>
      {url ? (
        <WebLink href={url} threadRef={threadRef} className="hover:text-foreground hover:underline">
          <T>View on host</T>
        </WebLink>
      ) : null}
    </div>
  );
}
