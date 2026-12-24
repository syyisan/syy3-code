import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon } from "lucide-react";
import type { ComponentPropsWithRef, MouseEventHandler } from "react";

import { Button } from "../ui/button";

export function AssistantSelectionMenu({
  ref,
  className = "fixed",
  onBlur,
  tooLong,
  onCite,
  onAskInSideChat,
  dismiss,
}: Pick<ComponentPropsWithRef<"div">, "ref" | "className" | "onBlur"> & {
  tooLong: boolean;
  onCite: MouseEventHandler<HTMLButtonElement> | undefined;
  onAskInSideChat: (() => void) | undefined;
  dismiss: () => void;
}) {
  const gt = useGT();
  return (
    <div
      ref={ref}
      onBlur={onBlur}
      role="toolbar"
      aria-label={gt("Selection actions")}
      className={`${className} z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg`}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {onCite ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          aria-label={
            tooLong ? gt("Selection is too long to cite") : gt("Cite selection in composer")
          }
          onClick={onCite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt("Shorten selection")
            : gt("Cite", { $context: "verb, button that quotes the selected text" })}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          onClick={onAskInSideChat}
        >
          <MessagesSquareIcon aria-hidden="true" />
          {gt("Ask in side chat")}
        </Button>
      ) : null}
    </div>
  );
}
