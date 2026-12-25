import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import {
  PROJECT_APPROVAL_LABEL,
  PROJECT_APPROVAL_WARNING,
  THREAD_APPROVAL_REVOKE_HINT,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, useGT, useMessages } from "gt-react";
import { memo, useId } from "react";
import { EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";
import { useEnvironmentScope } from "../../state/session";

interface ComposerPendingApprovalActionsProps {
  environmentId: EnvironmentId;
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg("Cancel", { $context: "verb, response to an approval request" }),
  },
  {
    decision: "decline",
    label: msg("Decline", { $context: "verb, response to an approval request" }),
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg("Approve", { $context: "verb, response to an approval request" }),
  },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  environmentId,
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options = DEFAULT_APPROVAL_OPTIONS,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const menuId = useId();
  const canRememberApproval = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const optionLabel = (label: string) => (options === DEFAULT_APPROVAL_OPTIONS ? m(label) : label);
  const primaryOptions = options.filter(
    (option) => option.decision === "decline" || option.decision === "accept",
  );
  const moreOptions = options.filter(
    (option) =>
      option.decision !== "decline" &&
      option.decision !== "accept" &&
      (option.scope !== "project" || canRememberApproval),
  );

  return (
    <>
      {primaryOptions.map((option) => {
        const buttonProps = {
          disabled: disabled || isResponding || !canRespond,
          "aria-description": option.warning,
          onClick: () => {
            if (!disabled && !isResponding && canRespond) {
              void onRespondToApproval(requestId, option.decision);
            }
          },
        };
        const content = (
          <>
            {option.warning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
            <span>{optionLabel(option.label)}</span>
          </>
        );
        const button = (
          <Button
            key={option.decision}
            {...buttonProps}
            size="sm-multiline"
            variant={option.decision === "accept" ? "default" : "outline"}
          >
            {content}
          </Button>
        );
        return option.warning ? (
          <Tooltip key={option.decision}>
            <TooltipTrigger render={button} />
            <TooltipPopup side="top">{option.warning}</TooltipPopup>
          </Tooltip>
        ) : (
          button
        );
      })}
      {moreOptions.length > 0 ? (
        <Menu>
          <MenuTrigger
            disabled={disabled || isResponding || !canRespond}
            render={
              <Button size="icon-sm" variant="outline" aria-label={gt("More approval options")} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
            {moreOptions.map((option) => {
              const warning =
                option.scope === "project" ? m(PROJECT_APPROVAL_WARNING) : option.warning;
              const labelId = `${menuId}-${option.decision}-label`;
              const descriptionId = `${menuId}-${option.decision}-warning`;
              return (
                <MenuItem
                  key={option.decision}
                  disabled={disabled || isResponding || !canRespond}
                  // Name and description point at their own text, so the warning is read once.
                  aria-labelledby={warning ? labelId : undefined}
                  aria-describedby={warning ? descriptionId : undefined}
                  onClick={() => {
                    if (!disabled && !isResponding && canRespond)
                      void onRespondToApproval(requestId, option.decision);
                  }}
                >
                  {warning ? (
                    <TriangleAlertIcon className="mt-1.5 size-3 self-start text-warning sm:mt-1" />
                  ) : null}
                  <span
                    className={cn(
                      "min-w-0 whitespace-normal wrap-break-word",
                      warning && "max-w-60",
                    )}
                  >
                    <span id={labelId}>
                      {option.scope === "project"
                        ? m(PROJECT_APPROVAL_LABEL)
                        : optionLabel(option.label)}
                    </span>
                    {warning ? (
                      <span id={descriptionId} className="block text-xs text-muted-foreground">
                        {warning}
                      </span>
                    ) : null}
                  </span>
                </MenuItem>
              );
            })}
            {moreOptions.some((option) => option.resetOnModeChange === true) ? (
              <p className="max-w-60 px-2 py-1 text-xs text-muted-foreground">
                {m(THREAD_APPROVAL_REVOKE_HINT)}
              </p>
            ) : null}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
});
