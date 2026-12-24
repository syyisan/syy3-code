import type { DesktopLauncherEntryState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { refreshDesktopLauncherEntryState } from "~/state/desktopLauncherEntry";
import { act, render, stubGlobal } from "../../../test/render";
import { LauncherEntrySettingsRow } from "./LauncherEntrySettingsRow";

const absent: DesktopLauncherEntryState = {
  availability: "available",
  entryPath: null,
  opensOtherApp: null,
  otherEntryPath: null,
};
const entryPath = "/home/test/.local/share/applications/syy3code-launcher.desktop";

it("adds and removes the AppImage, and explains when it cannot", async () => {
  let state = absent;
  const change = (next: DesktopLauncherEntryState) => vi.fn(async () => (state = next));
  const launcherEntry = {
    getState: async () => state,
    add: change({ ...absent, entryPath }),
    remove: change(absent),
  };
  using _bridge = stubGlobal("desktopBridge", {
    launcherEntry,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  const show = (next: DesktopLauncherEntryState) => {
    state = next;
    return act(() => refreshDesktopLauncherEntryState());
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <LauncherEntrySettingsRow />
    </AppAtomRegistryProvider>,
  );
  const add = screen.getByRole("button", { name: "Add" });
  const remove = screen.getByRole("button", { name: "Remove" });
  const useThisCopy = screen.getByRole("button", { name: "Use this copy" });

  await add.click();
  await expect.element(screen.getByText(entryPath, { exact: false })).toBeVisible();
  await expect.element(add).not.toBeInTheDocument();
  await remove.click();
  await expect.element(add).toBeEnabled();
  expect(launcherEntry.remove).toHaveBeenCalledOnce();

  await show({ ...absent, entryPath, opensOtherApp: "/opt/old.AppImage" });
  await expect.element(screen.getByText("/opt/old.AppImage", { exact: false })).toBeVisible();
  await expect.element(remove).toBeEnabled();
  await useThisCopy.click();
  await expect.element(useThisCopy).not.toBeInTheDocument();
  expect(launcherEntry.add).toHaveBeenCalledTimes(2);

  await show({ ...absent, otherEntryPath: "/apps/mine.desktop" });
  await expect
    .element(screen.getByText("/apps/mine.desktop already lists", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();

  await show({ ...absent, availability: "not-appimage" });
  await expect
    .element(screen.getByText("Only the AppImage needs this.", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();

  await show({ ...absent, availability: "not-linux" });
  await expect.element(screen.getByText("App launcher")).not.toBeInTheDocument();
});
