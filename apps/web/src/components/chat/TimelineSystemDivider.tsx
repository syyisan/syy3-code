import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { WorkLogButton, WorkLogRow } from "./WorkLog";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly centerDetail?: boolean;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly showDetailSeparator?: boolean;
  readonly wrapDetail?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const Icon = props.icon;
  const icon = (
    <span className={props.tone === "danger" ? "text-destructive" : "text-icon-muted"}>
      {Icon ? <Icon aria-hidden className="size-4 shrink-0" /> : null}
    </span>
  );
  const label = (
    <span
      className={cn(
        "flex min-w-0 flex-wrap gap-x-1.5",
        props.centerDetail ? "items-center" : "items-baseline",
        props.tone === "danger" && "text-destructive",
      )}
    >
      <span className="max-w-full shrink-0 font-medium">{props.label}</span>
      {props.detail ? (
        <span
          className={cn(
            "min-w-0 opacity-70",
            typeof props.detail === "string" &&
              (props.wrapDetail ? "wrap-anywhere whitespace-pre-wrap" : "truncate"),
          )}
        >
          {props.showDetailSeparator === false ? null : "·\u00a0"}
          {props.detail}
        </span>
      ) : null}
    </span>
  );

  return (
    <div className="py-1">
      {props.onAction ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <WorkLogButton
                aria-label={props.actionLabel}
                onClick={props.onAction}
                icon={icon}
                label={label}
                wrapLabel
              />
            }
          />
          <TooltipPopup side="top">{props.actionLabel}</TooltipPopup>
        </Tooltip>
      ) : (
        <WorkLogRow icon={icon} label={label} wrapLabel />
      )}
    </div>
  );
}
