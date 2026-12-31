import { useGT } from "gt-react";
import { useId, useRef, useState, type ComponentProps } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { TranslatedText } from "../translation/ContentTranslation";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { observeResize } from "~/lib/observeResize";
import { useSavedDisclosure } from "./savedDisclosures";

export function PullRequestCommentBody({
  className,
  viewKey,
  commentId,
  text,
  ...props
}: ComponentProps<typeof PullRequestMarkdown> & { viewKey: string; commentId: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useSavedDisclosure(viewKey, `comment:${commentId}`);
  const [overflowing, setOverflowing] = useState(false);
  const clip = useRef<HTMLDivElement>(null);
  const id = useId();

  return (
    <div className={cn("min-w-0", className)}>
      <div
        ref={clip}
        id={id}
        className={cn("relative", !expanded && "max-h-[240px] overflow-hidden")}
        onFocusCapture={() => setExpanded(true)}
      >
        <div
          ref={(element) => {
            if (element === null) return;
            return observeResize(element, ([entry]) => {
              if (entry) setOverflowing(entry.contentRect.height > 240);
            });
          }}
        >
          <TranslatedText text={text}>
            {(shown) => <PullRequestMarkdown {...props} text={shown.text} />}
          </TranslatedText>
        </div>
        {overflowing && !expanded ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent"
          />
        ) : null}
      </div>
      {overflowing ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="mt-2"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            if (expanded) clip.current?.scrollIntoView({ block: "nearest" });
            setExpanded(!expanded);
          }}
        >
          {expanded ? gt("Show less") : gt("Show full comment")}
        </Button>
      ) : null}
    </div>
  );
}
