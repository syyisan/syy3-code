import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/** Setup steps for another computer: install the desktop app, which includes the CLI, then run `command`. */
export function InstallCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>
          Install the desktop app, which includes the <code className="font-mono">syy3code</code>{" "}
          command, then run
        </T>
      </p>
      <CommandBlock command={command} />
    </div>
  );
}
