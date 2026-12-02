import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { WorktreeRepositoryChoice } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { DraftId } from "../composerDraftStore";
import { readWorktreeBaseBranch, setWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";

const mocks = vi.hoisted(() => ({
  choices: null as readonly WorktreeRepositoryChoice[] | null,
  refresh: vi.fn(),
}));

vi.mock("../hooks/useWorktreeRepositoryChoices", () => ({
  useWorktreeRepositoryChoices: () => ({
    choices: mocks.choices,
    tracksGitRepositories: false,
    refresh: mocks.refresh,
  }),
}));

const project = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("environment"),
  title: "work",
  workspaceRoot: "/work",
  defaultModelSelection: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scripts: [],
} satisfies EnvironmentProject;

it("re-reads the folders while no repository has a commit", async () => {
  mocks.choices = null;
  mocks.refresh.mockClear();
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );
  expect(mocks.refresh).not.toHaveBeenCalled();

  // A read that started before the first commit can answer after the picker was offered.
  mocks.choices = [];
  await screen.rerender(
    <WorktreeRepositoriesControl
      project={{ ...project }}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(screen.container.textContent).toBe("");

  window.dispatchEvent(new FocusEvent("focus"));
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
});

it("finds repositories typed without their accents or in Japanese", async () => {
  mocks.choices = ["Café", "検索ガイド", "a", "b", "c", "d", "e", "f", "g"].map((name, index) => ({
    repositoryPath: `/work/${index}`,
    // Folder names from macOS store marks separately.
    name: index === 1 ? name.normalize("NFD") : name,
  }));
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );
  await screen.getByRole("button", { name: /Repositories in the new worktree/ }).click();
  const filter = page.getByPlaceholder("Filter repositories");
  const shown = () =>
    page
      .getByRole("menuitemcheckbox")
      .elements()
      .map((row) => row.textContent?.normalize("NFC"));
  await filter.fill("cafe");
  await expect.poll(shown).toEqual(["Café"]);
  await filter.fill("ガイド");
  await expect.poll(shown).toEqual(["検索ガイド"]);
});

it("focuses the repository filter when the menu opens from the keyboard", async () => {
  mocks.choices = Array.from({ length: 9 }, (_, index) => ({
    repositoryPath: `/work/repo-${index + 1}`,
    name: `repo-${index + 1}`,
  }));
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  screen
    .getByRole("button", { name: /Repositories in the new worktree/ })
    .element()
    .focus();
  await userEvent.keyboard("{Enter}");
  const filter = page.getByPlaceholder("Filter repositories");
  await expect.element(filter).toHaveFocus();
  await userEvent.keyboard("repo-9");
  await expect.element(filter).toHaveValue("repo-9");
  await expect.element(page.getByRole("menuitemcheckbox")).toHaveTextContent("repo-9");

  // The branch field sits in the filtered list, but its typing stays its own.
  const baseBranch = page.getByRole("textbox", { name: "Base branch" });
  await baseBranch.click();
  await userEvent.keyboard("dev");
  await expect.element(baseBranch).toHaveValue("dev");
  await expect.element(filter).toHaveValue("repo-9");
});

it("keeps Unicode whitespace in the base branch while trimming ASCII padding", async () => {
  mocks.choices = [{ repositoryPath: "/work/api", name: "api" }];
  setWorktreeBaseBranch(project, "");
  await using screen = await render(
    <WorktreeRepositoriesControl
      project={project}
      draftTarget={DraftId.make("draft")}
      offersBaseBranch
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /^Repositories in the new worktree/ }));
  const baseBranch = page.getByRole("textbox", { name: "Base branch" });

  for (const space of ["\u00a0", "\u3000"]) {
    await userEvent.fill(baseBranch, `  release${space}  `);
    await expect.element(baseBranch).toHaveValue(`release${space}`);
    expect(readWorktreeBaseBranch(project)).toBe(`release${space}`);
  }
});
