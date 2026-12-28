import type { DesktopUninstallPlan } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { UninstallSettingsSection } from "./UninstallSettingsSection";

it("names the projects, folders and worktrees a complete uninstall deletes", async () => {
  const plan: DesktopUninstallPlan = {
    supported: true,
    isPackaged: true,
    appBundlePath: null,
    baseDir: "/home/test/.syy3code",
    paths: ["/home/test/.syy3code"],
    hasBackgroundService: false,
    cliCommandPath: null,
    homeWork: {
      projects: { path: "/home/test/.syy3code/projects", count: 2 },
      scratch: { path: "/home/test/.syy3code/scratch", count: 1 },
      worktreesPath: "/home/test/.syy3code/worktrees",
    },
  };
  const run = vi.fn(async () => undefined);
  using _bridge = stubGlobal("desktopBridge", { uninstall: { getPlan: async () => plan, run } });
  await using screen = await render(<UninstallSettingsSection />);

  await screen.getByRole("button", { name: /^Uninstall/ }).click();

  await expect
    .element(screen.getByText("2 project folders in /home/test/.syy3code/projects"))
    .toBeVisible();
  await expect
    .element(
      screen.getByText("1 folder of a thread without a project in /home/test/.syy3code/scratch"),
    )
    .toBeVisible();
  await expect
    .element(
      screen.getByText("Worktrees and their uncommitted changes in /home/test/.syy3code/worktrees"),
    )
    .toBeVisible();
  await expect.element(screen.getByText(/This cannot be undone\./)).toBeVisible();
  expect(run).not.toHaveBeenCalled();
});
