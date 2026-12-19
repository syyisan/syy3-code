import type { OrchestrationV2WindowsSandboxSetup } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { MessageCopyButton } from "./MessageCopyButton";

export function WindowsSandboxSetupNotice({
  setup,
}: {
  readonly setup: OrchestrationV2WindowsSandboxSetup;
}) {
  const gt = useGT();
  return (
    <div className="ms-7 space-y-2 py-1 text-sm leading-relaxed break-words text-foreground/80 select-text">
      <p>
        <T>
          Possible cause: your Windows account does not own{" "}
          <code>
            <Var>{setup.folder}</Var>
          </code>
          , or the <code>.git</code> or <code>.agents</code> folder in it. This happens when the
          folder was created from an administrator terminal.
        </T>
      </p>
      <p>
        <T>
          To fix it, clone the project into a new folder from a normal (not administrator) terminal
          and add that folder as a project.
        </T>
      </p>
      {setup.takeOwnershipCommand === undefined ? null : (
        <>
          <p>
            <T>
              Or make yourself the owner: open a terminal as administrator with the same Windows
              account, run the following command, then send your message again.
            </T>
          </p>
          <div className="flex items-start gap-1.5">
            <code className="min-w-0 break-all">{setup.takeOwnershipCommand}</code>
            <MessageCopyButton
              text={setup.takeOwnershipCommand}
              label={gt("Copy command")}
              size="icon-xs"
              variant="ghost"
            />
          </div>
        </>
      )}
    </div>
  );
}
