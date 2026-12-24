import type { EnvironmentContextRecord } from "@t3tools/contracts";

import { useGT } from "gt-react";

import { useEnvironmentLabel, useEnvironmentMachine } from "~/state/environments";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { APP_BASE_NAME } from "~/branding";

/**
 * Inline chip for a mentioned machine, in the composer and in sent messages. Prefers the
 * name this client knows the machine by, and draws it with its machine icon.
 */
export function EnvironmentContextChip(props: {
  record: Pick<EnvironmentContextRecord, "environmentId" | "label">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const knownLabel = useEnvironmentLabel(props.record.environmentId);
  const machineKind = useEnvironmentMachine(props.record.environmentId);
  const label = knownLabel?.trim() || props.record.label;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="environment"
            tabIndex={0}
            aria-label={gt("Machine, {label}", { label })}
            data-markdown-copy={props.copyMarkdown}
          >
            <EnvironmentMachineIcon kind={machineKind} />
            <ContextChipLabel>{label}</ContextChipLabel>
          </ContextChip>
        }
      />
      <TooltipPopup side="top">
        {knownLabel !== null
          ? gt("{appName} environment", { appName: APP_BASE_NAME })
          : gt("Machine not in this app")}
      </TooltipPopup>
    </Tooltip>
  );
}
