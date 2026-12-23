import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type VcsRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project");

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: () => ({ id: "project", environmentId: "primary", workspaceRoot: "/repo" }) as never,
  useQuietThreadShell: () => null,
  readThreadShell: () => null,
}));
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: false }) as never,
}));

const ref = (name: string, isRemote: boolean): VcsRef => ({
  name,
  isRemote,
  current: false,
  isDefault: false,
  worktreePath: null,
});
const REFS = [ref("main", false), ref("release", false), ref("origin/published", true)];

vi.mock(import("../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: () => ({
    data: { refs: REFS, isRepo: true, hasPrimaryRemote: true, nextCursor: null, totalCount: 3 },
    refs: REFS,
    error: null,
    isPending: false,
    isLoadingFirstPage: false,
    isFetchingNextPage: false,
    refresh: () => {},
    loadNext: () => {},
  }),
}));

import "~/index.css";
import { render } from "../../test/render";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";

it.each([
  { base: "origin/published", before: "auto", after: "auto" },
  { base: "origin/published", before: "manual", after: "manual" },
  { base: "release", before: "auto", after: "manual" },
] as const)(
  "picking $base as a worktree's base leaves $before machine selection $after",
  async ({ base, before, after }) => {
    const draftId = DraftId.make(`draft-${base}-${before}`);
    const threadId = ThreadId.make(`thread-${base}-${before}`);
    const { setLogicalProjectDraftThreadId, getDraftSession } = useComposerDraftStore.getState();
    setLogicalProjectDraftThreadId("repo", scopeProjectRef(environmentId, projectId), draftId, {
      threadId,
      envMode: "worktree",
      branch: "main",
      environmentSelection: before,
    });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <BranchToolbarBranchSelector
          environmentId={environmentId}
          threadId={threadId}
          draftId={draftId}
          envLocked={false}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option").filter({ hasText: base }));

    await expect.poll(() => getDraftSession(draftId)?.branch).toBe(base);
    expect(getDraftSession(draftId)?.environmentSelection).toBe(after);
  },
);
