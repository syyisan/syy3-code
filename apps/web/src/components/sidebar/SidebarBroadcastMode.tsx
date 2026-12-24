import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { EyeOffIcon } from "lucide-react";
import { memo } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";

/** Opens the setting instead of turning it off: one stray click must not reveal everything. */
export const SidebarBroadcastMode = memo(function SidebarBroadcastMode() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  if (!enabled) return null;
  return (
    <div className="mx-(--sidebar-row-content-inset) flex shrink-0 flex-col">
      <SharedTooltipTrigger
        render={
          <Button
            variant="outline"
            size="compact"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              void navigate({ to: "/settings/labs", hash: "broadcast-mode" });
            }}
          />
        }
        label={gt("Private details are hidden on screen. Open the setting.")}
        align="start"
      >
        <EyeOffIcon />
        <span className="min-w-0 truncate">
          <T>Broadcast mode on</T>
        </span>
      </SharedTooltipTrigger>
    </div>
  );
});
