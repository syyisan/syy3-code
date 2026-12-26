import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type VcsRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project");
const switchRef = vi.hoisted(() => vi.fn());

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (ref) =>
    ({ id: ref?.projectId, environmentId: "primary", workspaceRoot: "/repo" }) as never,
  useQuietThreadShell: () => null,
  readThreadShell: () => null,
}));
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../state/use-atom-command"), async () => {
  const { vcsEnvironment } = await import("../state/vcs");
  return {
    useAtomCommand: ((command: unknown) =>
      command === vcsEnvironment.switchRef
        ? switchRef
        : () =>
            Promise.resolve({
              _tag: "Success",
            })) as typeof import("../state/use-atom-command").useAtomCommand,
  };
});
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
import { act, render } from "../../test/render";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { BranchToolbar } from "./BranchToolbar";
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

it("keeps a draft in its new project when an earlier checkout completes", async () => {
  const draftId = DraftId.make("moved-draft");
  const threadId = ThreadId.make("moved-thread");
  const newProjectId = ProjectId.make("new-project");
  const store = useComposerDraftStore.getState();
  const started = Promise.withResolvers<void>();
  const checkedOut = Promise.withResolvers<{ _tag: "Success"; value: { refName: string } }>();
  switchRef.mockReset().mockImplementationOnce(() => {
    started.resolve();
    return checkedOut.promise;
  });
  store.setLogicalProjectDraftThreadId(
    "original-repo",
    scopeProjectRef(environmentId, projectId),
    draftId,
    {
      threadId,
      envMode: "local",
      branch: "main",
    },
  );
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
  await userEvent.click(page.getByRole("option", { name: "release", exact: true }));
  await started.promise;
  await act(() => {
    store.setLogicalProjectDraftThreadId(
      "new-repo",
      scopeProjectRef(environmentId, newProjectId),
      draftId,
      { threadId, envMode: "local", branch: "new-main" },
    );
  });
  await act(() => {
    checkedOut.resolve({ _tag: "Success", value: { refName: "release" } });
  });
  await expect.element(screen.getByRole("combobox")).toBeEnabled();
  expect(store.getDraftSession(draftId)).toMatchObject({
    projectId: newProjectId,
    branch: "new-main",
  });
});

it.each(["worktree", "local"] as const)(
  "starts from an empty search after a branch was chosen with Enter in %s mode",
  async (envMode) => {
    const draftId = DraftId.make(`draft-enter-${envMode}`);
    const threadId = ThreadId.make(`thread-enter-${envMode}`);
    switchRef.mockReset().mockResolvedValue({ _tag: "Success", value: { refName: "release" } });
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId("repo", scopeProjectRef(environmentId, projectId), draftId, {
        threadId,
        envMode,
        branch: "main",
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
    const trigger = screen.getByRole("combobox");
    const search = page.getByPlaceholder("Search refs...");

    await userEvent.click(trigger);
    await userEvent.type(search, "release");
    await expect
      .element(page.getByRole("option").filter({ hasText: "release" }).first())
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");
    await expect.element(search).not.toBeInTheDocument();

    await userEvent.click(trigger);
    await expect.element(search).toHaveValue("");
  },
);

it("only changes the base branch from Thread Details when a new worktree is forced", async () => {
  const draftId = DraftId.make("draft-forced-worktree");
  const threadId = ThreadId.make("thread-forced-worktree");
  const worktreePath = "/repo/.worktrees/previous";
  switchRef.mockReset().mockResolvedValue({ _tag: "Success", value: { refName: "release" } });
  const { setLogicalProjectDraftThreadId, getDraftSession } = useComposerDraftStore.getState();
  setLogicalProjectDraftThreadId("repo", scopeProjectRef(environmentId, projectId), draftId, {
    threadId,
    envMode: "worktree",
    branch: "main",
    worktreePath,
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <BranchToolbar
        layout="panel"
        panelSection="branch"
        forceNewWorktree
        environmentId={environmentId}
        threadId={threadId}
        projectId={projectId}
        worktreePath={worktreePath}
        isServerThread={false}
        showGitControls
        draftId={draftId}
        composerTarget={draftId}
        onEnvModeChange={() => {}}
        envMode="worktree"
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
        envLocked={false}
      />
    </AppAtomRegistryProvider>,
  );

  await userEvent.click(screen.getByRole("combobox"));
  await userEvent.click(page.getByRole("option", { name: "release", exact: true }));

  await expect.poll(() => getDraftSession(draftId)?.branch).toBe("release");
  expect(getDraftSession(draftId)).toMatchObject({ worktreePath: null, envMode: "worktree" });
  expect(switchRef).not.toHaveBeenCalled();
});
