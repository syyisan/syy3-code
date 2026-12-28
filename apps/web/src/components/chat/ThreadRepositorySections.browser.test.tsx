import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

const { BRANCH } = vi.hoisted(() => ({
  BRANCH: "feature/a-very-long-branch-name-that-never-fits-in-the-narrow-card",
}));
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: BRANCH,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: (() => status) as never },
  };
});

import { render } from "../../../test/render";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";
import { ThreadRepositorySections } from "./ThreadRepositorySections";

it("shows a repository's full branch name on hover", async () => {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("thread");
  useThreadRepositoryPinsStore
    .getState()
    .pin({ environmentId, threadId }, { repositoryPath: "/work/api", name: "api" });
  await using _screen = await render(
    <div className="ms-96 w-64">
      <ThreadRepositorySections
        environmentId={environmentId}
        threadId={threadId}
        projectId={ProjectId.make("project")}
        isServerThread={false}
        threadCwd={null}
        taskFolder={null}
        reachesTracked
        onTaskFolderChange={() => {}}
        explainsEmpty={false}
        showActions={false}
      />
    </div>,
  );
  expect(page.getByText(BRANCH).elements()).toHaveLength(1);

  await page.getByText("api", { exact: true }).hover();
  await expect.poll(() => page.getByText(BRANCH).elements()).toHaveLength(2);
});
