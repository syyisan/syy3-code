import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { openThreadWorkspaceDialog } from "../../state/threadWorkspace";
import { MissingWorkspaceWarning, ThreadWorkspaceDialogHost } from "./ThreadWorkspaceDialog";

const environmentId = EnvironmentId.make("local");
const mocks = vi.hoisted(() => ({ projects: [] as unknown[], move: vi.fn() }));

vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useProjects: () => mocks.projects,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.move }));

const project = (id: string, title: string): EnvironmentProject => ({
  id: ProjectId.make(id),
  environmentId,
  title,
  workspaceRoot: `/work/${id}`,
  defaultModelSelection: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scripts: [],
});

it("finds a project by a name typed without accents or in Japanese, and moves only to a shown one", async () => {
  mocks.projects = [
    project("menu", "Café".normalize("NFD")),
    project("search", "検索ガイド".normalize("NFD")),
    project("other", "Other"),
  ];
  mocks.move.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadWorkspaceDialogHost />
    </AppAtomRegistryProvider>,
  );
  await act(() =>
    openThreadWorkspaceDialog(scopeThreadRef(environmentId, ThreadId.make("thread")), "project"),
  );
  const search = page.getByRole("searchbox", { name: "Search projects" });
  await expect.element(search).toHaveFocus();
  await page.getByText("Other", { exact: true }).click();
  const moveButton = page.getByRole("button", { name: "Move thread" });
  await expect.element(moveButton).toBeEnabled();

  await search.fill("cafe");
  await expect.element(page.getByRole("radio")).toHaveAccessibleName(/^Caf/);
  await expect.element(moveButton).toBeDisabled();

  await search.fill("ガイド");
  await expect.element(page.getByRole("radio")).toHaveAccessibleName(/^検索/);

  await search.fill("zzz");
  await expect.element(page.getByText("No matching projects.")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.poll(() => page.getByRole("radio").elements().length).toBe(4);
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  expect(mocks.move).not.toHaveBeenCalled();
});

it("says why a missing worktree could not be recreated beside the ways to go on", async () => {
  const reason = `Could not recreate the worktree for branch 'feature' at /worktrees/feature. Branch 'feature' is checked out in the worktree at "/other".`;
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <MissingWorkspaceWarning
        thread={scopeThreadRef(environmentId, ThreadId.make("thread"))}
        path="/worktrees/feature"
        reason={reason}
        changeProject={false}
        canMove
        canLeaveProject
        checking={false}
        onCheck={() => undefined}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(page.getByText(reason)).toBeVisible();
  await expect.element(page.getByText(/send a message to try again/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Choose folder" })).toBeEnabled();
  await expect
    .element(page.getByRole("button", { name: "Continue without project" }))
    .toBeVisible();
});
