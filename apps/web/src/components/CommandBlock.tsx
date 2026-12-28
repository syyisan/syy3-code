import { msg, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";

import { Button } from "./ui/button";

export function CommandBlock({
  command,
  className,
  prominent = false,
  prompt = "$",
  wrap = false,
}: {
  readonly command: string;
  readonly className?: string;
  readonly prominent?: boolean;
  /** The shell's prompt character; PowerShell and cmd do not use `$`. */
  readonly prompt?: string;
  /** Show the whole command on several lines instead of truncating it. */
  readonly wrap?: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    },
  });
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 font-mono",
        prominent ? "px-4 py-3.5 text-base" : "px-3 py-2.5 text-sm",
        className,
      )}
    >
      <span dir="ltr" className={cn("min-w-0", wrap ? "break-all" : "truncate")}>
        <span className="mr-2 text-muted-foreground">{prompt}</span>
        {command}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={isCopied ? gt("Copied") : gt("Copy command")}
        onClick={() => copyToClipboard(command, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
