import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { DraftId } from "../composerDraftStore";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";

const mocks = vi.hoisted(() => ({
  choices: null as readonly [] | null,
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
