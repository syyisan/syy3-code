import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { EyeOffIcon } from "lucide-react";
import { memo } from "react";

import { useBroadcastModeShown } from "../../hooks/useBroadcastMode";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";

/** Opens the setting instead of turning it off: one stray click must not reveal everything. */
function BroadcastModePill({ onOpen }: { readonly onOpen?: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="outline"
          size="compact"
          onClick={() => {
            onOpen?.();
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
  );
}

export const SidebarBroadcastMode = memo(function SidebarBroadcastMode() {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (!useBroadcastModeShown()) return null;
  return (
    <div className="mx-(--sidebar-row-content-inset) flex shrink-0 flex-col">
      <BroadcastModePill onOpen={() => isMobile && setOpenMobile(false)} />
    </div>
  );
});

/** A pop-out has no sidebar, so its window says so along the bottom. */
export const PopoutBroadcastMode = memo(function PopoutBroadcastMode() {
  if (!useBroadcastModeShown()) return null;
  return (
    <div className="flex shrink-0 justify-center pb-2">
      <BroadcastModePill />
    </div>
  );
});
