import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type VcsRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project");
const switchRef = vi.hoisted(() => vi.fn());
const updateMetadata = vi.hoisted(() => vi.fn(() => Promise.resolve<unknown>({ _tag: "Success" })));
const stopSession = vi.hoisted(() => vi.fn(() => Promise.resolve({ _tag: "Success" })));
const serverThread = vi.hoisted(() => ({ current: null as object | null }));

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (ref) =>
    ({ id: ref?.projectId, environmentId: "primary", workspaceRoot: "/repo" }) as never,
  useQuietThreadShell: () => serverThread.current as never,
  readThreadShell: () => serverThread.current as never,
}));
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../state/use-atom-command"), async () => {
  const { vcsEnvironment } = await import("../state/vcs");
  const { threadEnvironment } = await import("../state/threads");
  return {
    useAtomCommand: ((command: unknown) =>
      command === vcsEnvironment.switchRef
        ? switchRef
        : command === threadEnvironment.updateMetadata
          ? updateMetadata
          : command === threadEnvironment.stopSession
            ? stopSession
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
const REFS = [
  ref("main", false),
  ref("release", false),
  ref("origin/published", true),
  // Picking the default branch from a worktree moves the thread to the project folder.
  { ...ref("trunk", false), isDefault: true },
];

vi.mock(import("../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: () => ({
    data: {
      refs: REFS,
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: REFS.length,
    },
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

it.each([
  { failing: "the move, for background work", moves: 1, checkouts: 0 },
  { failing: "the checkout", moves: 2, checkouts: 1 },
])("a started thread stays where it was when the server refuses $failing", async (test) => {
  const threadId = ThreadId.make("started-thread");
  const refused = AsyncResult.failure(Cause.fail(new Error("still running background agents")));
  const worktreePath = "/repo/.worktrees/current";
  serverThread.current = {
    id: threadId,
    environmentId,
    projectId,
    branch: "topic",
    worktreePath,
    runtime: { status: "idle" },
  };
  stopSession.mockClear();
  switchRef.mockReset().mockResolvedValue(refused);
  updateMetadata.mockReset().mockImplementation(() => {
    if (test.checkouts === 0) return Promise.resolve(refused);
    serverThread.current = { ...serverThread.current, branch: "trunk", worktreePath: null };
    return Promise.resolve({ _tag: "Success" });
  });
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <BranchToolbarBranchSelector
          environmentId={environmentId}
          threadId={threadId}
          envLocked
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(page.getByRole("option").filter({ hasText: "trunk" }));

    await expect.poll(() => updateMetadata.mock.calls.length).toBe(test.moves);
    await expect.element(screen.getByRole("combobox")).toBeEnabled();
    expect(switchRef).toHaveBeenCalledTimes(test.checkouts);
    expect(updateMetadata).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: { threadId, branch: "trunk", worktreePath: null, expectedBranch: undefined },
    });
    if (test.moves === 2) {
      expect(updateMetadata).toHaveBeenLastCalledWith({
        environmentId,
        input: { threadId, branch: "topic", worktreePath, expectedBranch: "trunk" },
      });
    }
    // The server ends the old session itself, and only once it accepted the move.
    expect(stopSession).not.toHaveBeenCalled();
  } finally {
    serverThread.current = null;
    updateMetadata.mockReset().mockResolvedValue({ _tag: "Success" });
  }
});
