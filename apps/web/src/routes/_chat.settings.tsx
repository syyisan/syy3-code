import { workspaceAreaProps } from "../lib/workspaceFocus";
import { Outlet, createFileRoute, useLocation, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { Button } from "../components/ui/button";
import { useSettingsRestore } from "../components/settings/SettingsPanels";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { SettingsScopeBoundary } from "../components/settings/SettingsScopeBoundary";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../components/settings/SettingsScopeSentence";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import {
  redirectSettingsEntry,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";

function RestoreDeviceDefaultsButton({ onRestored }: { onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="size-3.5" />
      <span className="max-sm:sr-only">
        <T>Restore device defaults</T>
      </span>
    </Button>
  );
}

function SettingsContentLayout() {
  const gt = useGT();
  const contentArea = workspaceAreaProps("settings", 1, gt("Settings content"));
  const navPathname = useLocation({ select: (location) => location.pathname });
  const pathname = useRenderedSettingsPathname();
  const { search, environment } = useSettingsScope();
  const contentScopeKey =
    pathname === "/settings/diagnostics" ||
    pathname === "/settings/providers" ||
    pathname === "/settings/inference"
      ? environment?.environmentId
      : JSON.stringify(search);
  const [restoreSignal, setRestoreSignal] = useState(0);

  return (
    <AppRouteModal label={gt("Settings")}>
      <div className="relative flex min-h-0 flex-1">
        <SettingsSidebarNav pathname={navPathname} />
        <div {...contentArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
            <SettingsBreadcrumb pathname={pathname} />
            <div className="ms-auto flex shrink-0 items-center gap-1">
              {pathname === "/settings/general" ? (
                <RestoreDeviceDefaultsButton
                  onRestored={() => setRestoreSignal((value) => value + 1)}
                />
              ) : null}
              <AppRouteModalClose />
            </div>
          </header>
          {/* Switches render a `position: fixed` input. Uncontained, it escapes the masked scroller
              and Chromium 136 and older paint the mask itself, a black pane. */}
          <div
            key={`${contentScopeKey}:${restoreSignal}`}
            className="contain-layout min-h-0 flex flex-1 flex-col"
          >
            <SettingsScopeBoundary pathname={pathname}>
              <Outlet />
            </SettingsScopeBoundary>
          </div>
        </div>
      </div>
    </AppRouteModal>
  );
}

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const pathname = useRenderedSettingsPathname();
  return (
    <SettingsScopeProvider
      search={rawSearch}
      singleEnvironment={
        pathname === "/settings/providers" ||
        pathname === "/settings/inference" ||
        pathname === "/settings/tools" ||
        pathname === "/settings/secrets"
      }
      deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has(pathname)}
      onChange={(next) => {
        // Send every axis so retain middleware recognizes "all" as an explicit target.
        void navigate({
          // Read at call time: subscribing would hand every scope consumer a new context value on
          // each click. A pending navigation's target wins over the page still on screen.
          to: router.state.location.pathname,
          search: () => ({
            project: next.project,
            machine: next.machine,
            checkout: next.checkout,
          }),
          hash: "",
          resetScroll: false,
        });
      }}
    >
      <SettingsContentLayout />
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateSettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: redirectSettingsEntry,
  component: SettingsRouteLayout,
});
