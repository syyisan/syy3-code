import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  CheckpointRef,
  CheckpointScopeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type AssetResource,
  type ClientSettings,
  type OrchestrationGetTurnDiffResult,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { typesIntoComposer } from "../../test/typesIntoComposer";
import { makeThreadFixture } from "~/test-fixtures";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previews: new Map<string | null, ResultAtom<ReviewDiffPreviewResult>>(),
  previewByCwd: new Map<string, ResultAtom<ReviewDiffPreviewResult>>(),
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  patchByPath: new Map<string, ResultAtom<ReviewDiffPreviewSource>>(),
  diffFilesCollapsed: false,
  project: { workspaceRoot: "/project", repositoryIdentity: null } as {
    workspaceRoot: string;
    repositoryIdentity: { rootPath: string } | null;
    trackedFolders?: ReadonlyArray<unknown>;
  },
  toolCallItem: null as unknown,
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  statusByCwd: new Map<string, ResultAtom<VcsStatusResult>>(),
  taskFolder: null as ResultAtom<unknown> | null,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  checkpoints: [] as unknown[],
  threadStructure: null as unknown,
  checkpointDiff: null as Partial<OrchestrationGetTurnDiffResult> | null,
  editorOpens: [] as string[],
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { cwd: string; baseRef?: string } }) =>
      state.previewByCwd.get(input.cwd) ?? state.previews.get(input.baseRef ?? null)!,
    branchCommits: () => state.commits,
    diffFilePatch: ({ input }: { input: { request: { file: { path: string } } } }) =>
      state.patchByPath.get(input.request.file.path) ?? state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) =>
      state.statusByCwd.get(input.cwd) ?? state.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useThreadWorkspace: () =>
    state.thread === null
      ? null
      : { projectId: state.thread.projectId, worktreePath: state.thread.worktreePath },
  useProject: () => state.project,
  useThreadCheckpointSummaries: () => state.checkpoints,
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => state.threadStructure,
  useEnvironmentSupportsReviewFileGroups: () => true,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => state.taskFolder },
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: state.diffFilesCollapsed }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: state.checkpointDiff, error: null, isPending: false }),
  useTurnItemDetail: () => ({
    data: state.toolCallItem ? { item: state.toolCallItem } : null,
    error: null,
    isPending: false,
  }),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/editorPreferences", () => ({
  useOpenInPreferredEditor: () => async (target: string) => {
    state.editorOpens.push(target);
    return { _tag: "Success" };
  },
}));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (
    environmentId: EnvironmentId | null,
    resource: AssetResource | null,
    revision?: string | null,
  ) => {
    const correctFile = resource && "path" in resource && resource.path === "logo.png";
    const correctScope =
      resource?._tag === "draft-workspace-file"
        ? state.thread === null && resource.cwd === cwd
        : resource?._tag === "workspace-file" && resource.threadId === state.thread?.id;
    return correctFile && correctScope && environmentId === state.threadRef?.environmentId
      ? {
          _tag: "Success" as const,
          url: `data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==#${revision ?? ""}`,
          expiresAt: Number.MAX_SAFE_INTEGER,
        }
      : { _tag: "Failure" as const };
  },
}));
vi.mock("./diffs/DiffFileTree", () => ({
  DiffFileTree: (props: {
    entries: ReadonlyArray<{ path: string }>;
    onSelectFile: (path: string) => void;
  }) =>
    props.entries.map(({ path }) => (
      <button key={path} type="button" onClick={() => props.onSelectFile(path)}>
        {`Jump to ${path}`}
      </button>
    )),
}));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildDiffReviewComment } from "~/reviewCommentContext";
import {
  selectThreadDiffPanelSelection,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const cwd = "/project-worktree";
const errorMessage = "Could not find a common commit between 'origin/orphan' and HEAD.";

function preview(): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: "",
        diffHash: "empty",
        truncated: false,
        patchesDeferred: true,
        files: [],
      },
    ],
  };
}

function setup(failedBaseRef: string | null) {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  };
  reset();
  state.diffFilesCollapsed = false;
  state.project = { workspaceRoot: "/project", repositoryIdentity: null };
  state.statusByCwd.clear();
  state.patchByPath.clear();
  state.taskFolder = null;
  state.toolCallItem = null;
  state.checkpoints = [];
  state.threadStructure = null;
  state.checkpointDiff = null;
  state.editorOpens = [];
  const patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.patch = patch;
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.previews.clear();
  state.previewByCwd.clear();
  state.previews.set(null, Atom.make(AsyncResult.success(preview())));
  state.previews.set("main", Atom.make(AsyncResult.success(preview())));
  state.previews.set(failedBaseRef, Atom.make(AsyncResult.fail(new Error(errorMessage))));
  state.config = Atom.make(null);
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/orphan"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, failedBaseRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    patch,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

it.each([
  {
    name: "a saved unrelated branch",
    failedBaseRef: "origin/orphan",
    recovery: "Automatic",
    baseRef: null,
  },
  {
    name: "an automatic base with unrelated history",
    failedBaseRef: null,
    recovery: "main",
    baseRef: "main",
  },
])(
  "recovers from $name without leaving the diff panel",
  async ({ failedBaseRef, recovery, baseRef }) => {
    using context = setup(failedBaseRef);
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText(errorMessage, { exact: true })).toBeVisible();
    const selector = screen.getByRole("combobox", { name: /Change comparison target/ });
    await vi.waitFor(() => expect(selector.query()).not.toBeNull());
    await userEvent.click(selector);
    await expect.element(page.getByRole("option", { name: "main", exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: recovery, exact: true }));
    await expect.element(screen.getByText("No net changes in this selection.")).toBeVisible();
    await expect.element(screen.getByText(errorMessage, { exact: true })).not.toBeInTheDocument();
    const key = scopedThreadKey(context.threadRef);
    await vi.waitFor(() => {
      expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({ kind: "branch", baseRef });
      expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe(baseRef);
    });
  },
);

it("opens a repository-relative file from a nested project without a remote", async () => {
  using context = setup("origin/orphan");
  state.thread = { ...state.thread!, worktreePath: null };
  const path = "project/back\\slash.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  state.status = Atom.make(
    AsyncResult.success({
      ...AsyncResult.getOrElse(context.registry.get(state.status), () => {
        throw new Error("Missing status");
      }),
      workingTree: { rootPath: "/", files: [], insertions: 0, deletions: 0 },
    }),
  );
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
  ).toMatchObject({ activeSurfaceId: "file:back\\slash.txt" });
});

// The file panel reads below the thread's folder; anything else goes to the editor.
it.each([
  { repository: `${cwd}/api`, surface: "file:api/notes.txt" },
  { repository: `${cwd}/~`, surface: null },
  { repository: `${cwd}/api\\..`, surface: null },
  { repository: `${cwd}/a:repo`, surface: "file:a:repo/notes.txt" },
  { repository: "/elsewhere/api", surface: null },
])("opens a selected repository's changed file at $repository", async ({ repository, surface }) => {
  using context = setup(null);
  const path = "notes.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  const threadFolderStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(AsyncResult.success({ ...threadFolderStatus, isRepo: false }));
  state.project = { ...state.project, trackedFolders: [{}] };
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
      },
    }),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  const { activeSurfaceId } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    context.threadRef,
  );
  expect(activeSurfaceId?.startsWith("file:") ? activeSurfaceId : null).toBe(surface);
  expect(state.editorOpens).toEqual(surface === null ? [`${repository}/${path}`] : []);
});

it.each([
  { names: ["api"], selected: "api", moved: ["before repositories", "api"] },
  { names: ["api", "web"], selected: "api", moved: ["api"] },
  { names: ["api", "web"], selected: "web", moved: ["web"] },
])(
  "keeps saved comments with their repository: $selected of $names",
  async ({ names, selected, moved }) => {
    using context = setup(null);
    const path = "package.json";
    const diff = (body: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}`;
    const metadata = preview();
    const repositories = names.map((name) => ({
      repositoryPath: `${cwd}/${name}`,
      name,
      worktreePath: `${cwd}/${name}`,
    }));
    for (const { repositoryPath } of repositories) {
      const source = {
        ...metadata.sources[0]!,
        kind: "working-tree" as const,
        patchesDeferred: false,
        files: [{ path, previousPath: null, additions: 2, deletions: 1 }],
        diff: diff("@@ -1 +1,2 @@\n-old\n+inserted\n+new\n"),
      };
      state.previewByCwd.set(
        repositoryPath,
        Atom.make(AsyncResult.success({ ...metadata, sources: [source] })),
      );
    }
    const folderStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
    state.status = Atom.make(AsyncResult.success({ ...folderStatus, isRepo: false }));
    state.project = { ...state.project, trackedFolders: [{}] };
    state.threadStructure = {
      projection: { runs: [], subagents: [], checkpointScopes: [], checkpoints: [] },
    };
    state.taskFolder = Atom.make(AsyncResult.success({ taskFolder: { root: cwd, repositories } }));
    useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
    useDiffPanelStore.getState().selectGitRepository(context.threadRef, `${cwd}/${selected}`);

    const quoted = parsePatchFiles(diff("@@ -1 +1 @@\n-old\n+new\n"))[0]!.files[0]!;
    const drafts = useComposerDraftStore.getState();
    const saved = [
      ["before repositories", "unstaged"],
      ["api", `unstaged:${cwd}/api`],
      ["web", `unstaged:${cwd}/web`],
    ].map(([text, sectionId]) =>
      buildDiffReviewComment({
        id: text!,
        sectionId: sectionId!,
        sectionTitle: "Uncommitted",
        filePath: path,
        fileDiff: quoted,
        range: { start: 1, end: 1, side: "additions" },
        text: text!,
      })!,
    );
    using stack = new DisposableStack();
    stack.defer(() =>
      useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true),
    );
    drafts.setReviewComments(context.threadRef, saved);

    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("inserted", { exact: true })).toBeVisible();
    // The diff put a line above the quoted one, so the comments it takes for its own move down.
    const comments = () =>
      useComposerDraftStore.getState().getComposerDraft(context.threadRef)?.reviewComments ?? [];
    await vi.waitFor(() =>
      expect(
        comments().flatMap((comment) => (comment.rangeLabel === "+2" ? [comment.text] : [])),
      ).toEqual(moved),
    );
    expect(comments()).toHaveLength(saved.length);
  },
);

// A repository the picker selects in a plain task folder has a status of its own.
it.each([
  { checkout: "the thread folder", repository: null },
  { checkout: "a selected repository", repository: `${cwd}/api` },
])("rereads the Uncommitted list after the Git menu commits $checkout", async ({ repository }) => {
  using context = setup(null);
  const path = "committed.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  let reads = 0;
  state.previews.set(
    null,
    Atom.readable(() => {
      reads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  const dirty = (insertions: number) =>
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: insertions > 0,
      workingTree: { rootPath: cwd, files: [], insertions, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    });
  const status = Atom.make(dirty(1));
  if (repository === null) {
    state.status = status;
  } else {
    state.status = Atom.make(
      AsyncResult.success({
        ...AsyncResult.getOrThrow(dirty(0)),
        isRepo: false,
        refName: null,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      }),
    );
    state.statusByCwd.set(repository, status);
    state.project = { ...state.project, trackedFolders: [{}] };
    state.taskFolder = Atom.make(
      AsyncResult.success({
        taskFolder: {
          root: cwd,
          repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
        },
      }),
    );
  }
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  const readsBeforeCommit = reads;
  // The commit leaves nothing uncommitted, and status says so.
  context.registry.set(status, dirty(0));
  await vi.waitFor(() => expect(reads).toBeGreaterThan(readsBeforeCommit));
});
const commitList = (...subjects: string[]): ReviewBranchCommitsResult => ({
  commits: subjects.map((subject, index) => ({
    sha: `${index}`.repeat(40),
    subject,
    committedAt: "2026-10-30T00:00:00.000Z",
  })),
  truncated: false,
});

const renderPanel = (context: ReturnType<typeof setup>) =>
  render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

async function openCommitsMenu() {
  await userEvent.click(page.getByRole("button", { name: /^Diff scope:/ }));
  await userEvent.click(page.getByRole("menuitem", { name: "Commits" }));
}

it("lists the new branch's commits after a checkout", async () => {
  using context = setup("origin/orphan");
  let commits = commitList("Commit on dev");
  state.commits = Atom.readable(() => AsyncResult.success(commits));
  await using _screen = await renderPanel(context);
  await openCommitsMenu();
  await expect.element(page.getByText("Commit on dev")).toBeVisible();
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  const status = state.status as Atom.Writable<AsyncResult.AsyncResult<VcsStatusResult, Error>>;
  commits = commitList("Commit on topic");
  await act(() =>
    context.registry.set(
      status,
      AsyncResult.success({
        ...AsyncResult.getOrThrow(context.registry.get(status)),
        refName: "topic",
      }),
    ),
  );
  await openCommitsMenu();
  await expect.element(page.getByText("Commit on topic")).toBeVisible();
  await expect.element(page.getByText("Commit on dev")).not.toBeInTheDocument();
});

it("shows loading, not the old branch's commits, until the list after a checkout arrives", async () => {
  using context = setup("origin/orphan");
  let current: AsyncResult.AsyncResult<ReviewBranchCommitsResult, Error> = AsyncResult.success(
    commitList("Commit on dev"),
  );
  // As an environment query does: cached past its last reader, and a refetch keeps the old value.
  const source = Atom.make(() => current).pipe(Atom.keepAlive);
  state.commits = Atom.readable(
    (get) => get(source),
    (refresh) => {
      current = AsyncResult.waiting(current);
      refresh(source);
    },
  ).pipe(Atom.keepAlive);
  const settle = (next: typeof current) =>
    act(() => {
      current = next;
      context.registry.refresh(source);
    });
  await using _screen = await renderPanel(context);
  await openCommitsMenu();
  await expect.element(page.getByText("Commit on dev")).toBeVisible();
  // Opening the submenu rereads the list; let that read settle before the checkout.
  await settle(AsyncResult.success(commitList("Commit on dev")));
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  const status = state.status as Atom.Writable<AsyncResult.AsyncResult<VcsStatusResult, Error>>;
  await act(() =>
    context.registry.set(
      status,
      AsyncResult.success({
        ...AsyncResult.getOrThrow(context.registry.get(status)),
        refName: "topic",
      }),
    ),
  );
  await openCommitsMenu();
  await expect.element(page.getByText("Loading commits...")).toBeVisible();
  await expect.element(page.getByText("Commit on dev")).not.toBeInTheDocument();
  await settle(AsyncResult.success(commitList("Commit on topic")));
  await expect.element(page.getByText("Commit on topic")).toBeVisible();
});

it.each([
  { opened: [], shown: "Arrived later", hidden: "No commits on this branch." },
  { opened: ["Listed first"], shown: "Listed first", hidden: "Arrived later" },
])("shows $shown when a newer list arrives over $opened", async ({ opened, shown, hidden }) => {
  using context = setup("origin/orphan");
  const commits = Atom.make<AsyncResult.AsyncResult<ReviewBranchCommitsResult, Error>>(
    AsyncResult.success(commitList(...opened)),
  );
  state.commits = commits;
  await using _screen = await renderPanel(context);
  await openCommitsMenu();
  await expect
    .element(page.getByText(opened[0] ?? "No commits on this branch.", { exact: true }))
    .toBeVisible();
  await act(() => context.registry.set(commits, AsyncResult.success(commitList("Arrived later"))));
  await expect.element(page.getByText(shown, { exact: true })).toBeVisible();
  await expect.element(page.getByText(hidden, { exact: true })).not.toBeInTheDocument();
});

it("reads the commit list when the scope menu opens, and again after Refresh diff", async () => {
  using context = setup(null);
  let reads = 0;
  state.commits = Atom.readable(() => {
    reads += 1;
    return AsyncResult.success(commitList("Commit on dev"));
  });
  await using _screen = await renderPanel(context);
  const scope = page.getByRole("button", { name: /^Diff scope:/ });
  const commitsRow = page.getByRole("menuitem", { name: "Commits" });
  await expect.element(scope).toBeVisible();
  expect(reads).toBe(0);
  await userEvent.click(scope);
  await expect.element(commitsRow).toBeVisible();
  const firstReads = reads;
  expect(firstReads).toBeGreaterThan(0);
  await userEvent.keyboard("{Escape}");
  await expect.element(commitsRow).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Refresh diff" }));
  await userEvent.click(scope);
  await expect.element(commitsRow).toBeVisible();
  expect(reads).toBeGreaterThan(firstReads);
});

it("explains a branch diff whose only changes are hidden test files", async () => {
  using context = setup("origin/orphan");
  using _hideTestFiles = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
    },
  };
  const path = "math.test.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide test files", exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Show test files", { exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
});

it.each([false, true])(
  "expands an unloaded file on the first click with default collapse %s",
  async (collapsed) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = collapsed;
    const path = `pending-${collapsed}.txt`;
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
    };
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: `Expand ${path}`, exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
        }),
      ),
    );
    const loadedToggle = screen.getByRole("button", { name: `Collapse ${path}`, exact: true });
    await expect.element(loadedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(loadedToggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  },
);

it.each(["saved", "draft"] as const)(
  "previews an expanded binary diff in a %s thread",
  async (kind) => {
    using context = setup("origin/orphan");
    using cleanup = new DisposableStack();
    cleanup.defer(() =>
      useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true),
    );
    state.diffFilesCollapsed = true;
    const draftId = DraftId.make("draft-image-preview");
    if (kind === "draft") {
      state.thread = null;
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(
          scopeProjectRef(context.threadRef.environmentId, ProjectId.make("project")),
          draftId,
          { threadId: context.threadRef.threadId, worktreePath: cwd },
        );
    }
    const path = "logo.png";
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 0, deletions: 0 }],
    };
    const previewAtom = Atom.make(
      AsyncResult.success({ ...metadata, sources: [source] }, { timestamp: 1 }),
    );
    state.previews.set("main", previewAtom);
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={kind === "saved" ? context.threadRef : null}
            composerDraftTarget={kind === "saved" ? context.threadRef : draftId}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const image = screen.getByRole("img", { name: path });
    await expect.element(image).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: `Expand ${path}`, exact: true }));
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\nindex 19fc4a5..fd0af9e 100644\nBinary files a/${path} and b/${path} differ\n`,
        }),
      ),
    );
    await expect.element(image).toBeVisible();
    const src = image.element().getAttribute("src") ?? "";
    await act(() =>
      context.registry.set(
        previewAtom,
        AsyncResult.success({ ...metadata, sources: [source] }, { timestamp: 2 }),
      ),
    );
    await expect.element(image).not.toHaveAttribute("src", src);
    await userEvent.click(screen.getByRole("button", { name: `Collapse ${path}`, exact: true }));
    await expect.element(image).not.toBeInTheDocument();
  },
);

it("keeps a file that appears later collapsed after another one was expanded", async () => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  const metadata = preview();
  const stat = (path: string) => ({ path, previousPath: null, additions: 1, deletions: 1 });
  const diff = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;
  const source = { ...metadata.sources[0]!, files: [stat("first.txt")], diff: diff("first.txt") };
  const previewAtom = Atom.make(
    AsyncResult.success({ ...metadata, sources: [{ ...source, patchesDeferred: false }] }),
  );
  state.previews.set("main", previewAtom);
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Expand first.txt", exact: true }));
  await act(() =>
    context.registry.set(
      previewAtom,
      AsyncResult.success({
        ...metadata,
        sources: [
          {
            ...source,
            patchesDeferred: false,
            files: [stat("first.txt"), stat("second.txt")],
            diff: diff("first.txt") + diff("second.txt"),
          },
        ],
      }),
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: "Expand second.txt", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

const longFileLines = Array.from({ length: 300 }, (_, index) => `SELECT ${index + 1};`);

async function renderLongFileDiff(context: ReturnType<typeof setup>, path: string) {
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: longFileLines.length, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
        <textarea aria-label="Paste target" />
      </RegistryContext.Provider>,
    ),
  );
  await userEvent.click(screen.getByRole("button", { name: `Expand ${path}`, exact: true }));
  await act(() =>
    context.registry.set(
      context.patch,
      AsyncResult.success({
        ...source,
        diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${longFileLines.length} @@\n${longFileLines.map((line) => `+${line}\n`).join("")}`,
      }),
    ),
  );
  await expect.element(screen.getByText(longFileLines[0]!, { exact: true })).toBeVisible();
  const pasteTarget = screen
    .getByRole("textbox", { name: "Paste target" })
    .element() as HTMLTextAreaElement;
  // A copy that writes nothing must not pass with an earlier test's clipboard.
  pasteTarget.value = "nothing was copied";
  pasteTarget.select();
  await userEvent.copy();
  pasteTarget.value = "";
  return {
    screen: stack.move(),
    row: (line: number) =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`) ?? null,
    scroller: screen.container.querySelector<HTMLElement>(".diff-render-surface")!,
    copiedRows: async () => {
      await userEvent.copy();
      pasteTarget.focus();
      await userEvent.paste();
      return pasteTarget.value.trimEnd().split("\n");
    },
  };
}

it("copies every row of a long file after select all inside its diff", async () => {
  using context = setup("origin/orphan");
  const diff = await renderLongFileDiff(context, "select-all.sql");
  await using _screen = diff.screen;
  await userEvent.click(diff.row(2)!);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  expect(await diff.copiedRows()).toEqual(longFileLines);
});

it("copies a selection whose first row has scrolled out of the mounted rows", async () => {
  using context = setup("origin/orphan");
  const diff = await renderLongFileDiff(context, "scrolled-selection.sql");
  await using _screen = diff.screen;
  await userEvent.click(diff.row(1)!);
  const last = diff.row(20)!;
  const selected = new Promise((resolve) =>
    document.addEventListener("selectionchange", resolve, { once: true }),
  );
  document.getSelection()!.setBaseAndExtent(diff.row(1)!, 0, last, last.childNodes.length);
  await selected;
  diff.scroller.scrollTop = 4000;
  await vi.waitFor(() => {
    expect(diff.row(205)).not.toBeNull();
    expect(diff.row(1)).toBeNull();
  });
  expect(await diff.copiedRows()).toEqual(longFileLines.slice(0, 20));
});

it("says a turn diff cut off at the server's size limit is incomplete", async () => {
  using context = setup("origin/orphan");
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: "diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -0,0 +1 @@\n+visible\n\n[truncated]",
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("first.txt", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
  const diff = document.querySelector("diffs-container")!;
  // Space pages the diff; letters still go to the composer.
  expect(typesIntoComposer(diff, " ")).toBe(false);
  expect(typesIntoComposer(diff, " ", true)).toBe(false);
  expect(typesIntoComposer(diff, "a")).toBe(true);
});

it("shows a turn's repositories in a folder that is not a Git repository", async () => {
  using context = setup("origin/orphan");
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const patch = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;
  const repository = (name: string) => ({
    scopeId: CheckpointScopeId.make(`scope-${name}`),
    name,
    repositoryPath: `${cwd}/${name}`,
    cwd: `${cwd}/${name}`,
    relativePath: name,
    files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
    baselineMissing: false,
  });
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "missing",
      files: [],
      repositories: [repository("api"), repository("web")],
      assistantMessageId: null,
      completedAt: "2026-11-10T00:00:00.000Z",
    },
  ];
  state.checkpointDiff = {
    threadId: context.threadRef.threadId,
    fromTurnCount: 0,
    toTurnCount: 1,
    diff: "",
    repositories: ["api", "web"].map((name) => ({
      name,
      repositoryPath: `${cwd}/${name}`,
      relativePath: name,
      diff: patch("README.md"),
    })),
  };
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, width: 390, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          mode="embedded"
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  const api = screen.getByRole("button", { name: "Collapse api/README.md", exact: true });
  const web = screen.getByRole("button", { name: "Collapse web/README.md", exact: true });
  await expect.element(api).toBeVisible();
  await expect.element(web).toBeVisible();
  // Both pickers keep their labels in a phone-width panel.
  await expect.element(screen.getByText("Latest turn", { exact: true })).toBeVisible();
  const picker = screen.getByRole("button", { name: "Repository: All repositories" });
  await expect.element(picker.getByText("All repositories")).toBeVisible();
  await userEvent.click(picker);
  await userEvent.click(page.getByRole("menuitemradio", { name: "web" }));
  await expect.element(web).toBeVisible();
  await expect.element(api).not.toBeInTheDocument();
});

// Paths as git's numstat reports them; the parsed patch keeps their edge whitespace.
it.each([
  { path: " leading.ts", name: " leading.ts" },
  { path: "src/trailing.ts ", name: "src/trailing.ts " },
])("reveals the turn file $path picked from the changed files", async ({ path, name }) => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\t\n@@ -0,0 +1 @@\n+revealed\n`,
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"), path);
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: `Collapse ${name}`, exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("moves off a selected turn a rewind discarded", async () => {
  using context = setup("main");
  const checkpoint = (turn: number) => ({
    runId: RunId.make(`run-${turn}`),
    checkpointTurnCount: turn,
    checkpointRef: CheckpointRef.make(`ref-${turn}`),
    status: "ready",
    files: [],
    assistantMessageId: null,
    completedAt: `2026-01-01T00:00:0${turn}Z`,
  });
  const panel = () => (
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>
  );
  const selection = () =>
    selectThreadDiffPanelSelection(useDiffPanelStore.getState(), context.threadRef);
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run-2"));

  // The thread has not loaded, so its missing turns say nothing about a rewind.
  await using screen = await render(panel());
  expect(selection()).toMatchObject({ kind: "turn", turnId: "run-2" });

  state.threadStructure = {
    projection: { checkpoints: [], checkpointScopes: [], runs: [], subagents: [] },
  };
  state.checkpoints = [checkpoint(1), checkpoint(2), checkpoint(3)];
  await screen.rerender(panel());
  await expect.element(screen.getByText("Turn 2", { exact: true }).first()).toBeVisible();
  expect(selection()).toMatchObject({ kind: "turn", turnId: "run-2" });

  state.checkpoints = [checkpoint(1)];
  await screen.rerender(panel());
  await expect.element(screen.getByText("Latest turn", { exact: true }).first()).toBeVisible();
  expect(selection()).toMatchObject({ kind: "turn", turnId: "run-1" });

  state.checkpoints = [];
  await screen.rerender(panel());
  await expect.element(screen.getByText("Changes", { exact: true }).first()).toBeVisible();
  expect(selection()).toEqual({ kind: "branch", baseRef: "main" });
});

it("opens a file from a tool call's diff by the path its agent recorded", async () => {
  using context = setup("origin/orphan");
  // A local thread in a project that is the repository's apps/web folder.
  state.thread = { ...state.thread!, worktreePath: null };
  state.project = { workspaceRoot: "/repo/apps/web", repositoryIdentity: { rootPath: "/repo" } };
  const status = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(
    AsyncResult.success({ ...status, workingTree: { ...status.workingTree, rootPath: "/repo" } }),
  );
  // Claude's Edit can record a path relative to the workspace, unlike the repository's diffs.
  state.toolCallItem = {
    type: "file_change",
    fileName: "src/a.ts",
    diffStr: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-before\n+after\n",
  };
  useDiffPanelStore.getState().selectToolCall(context.threadRef, {
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make("edit"),
    revision: "1",
  });
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText("src/a.ts", { exact: true }));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
    ).toMatchObject({ activeSurfaceId: "file:src/a.ts" }),
  );
});

it("filters base-ref dropdown rows against the search query", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  const automaticOption = page.getByRole("option", { name: "Automatic", exact: true });
  const mainOption = page.getByRole("option", { name: "main", exact: true });
  const remoteOption = page.getByRole("option", { name: /origin\/orphan/ });

  await expect.element(automaticOption).toBeVisible();
  await expect.element(mainOption).toBeVisible();
  await expect.element(remoteOption).toBeVisible();

  await userEvent.fill(searchInput, "zzz-no-match");
  await expect.element(page.getByText("No matching refs.", { exact: true })).toBeVisible();
  await expect.element(automaticOption).not.toBeInTheDocument();
  await expect.element(mainOption).not.toBeInTheDocument();
  await expect.element(remoteOption).not.toBeInTheDocument();

  await userEvent.fill(searchInput, "main");
  await expect.element(mainOption).toBeVisible();
  await expect.element(automaticOption).not.toBeInTheDocument();
  await expect.element(remoteOption).not.toBeInTheDocument();

  await userEvent.clear(searchInput);
  await expect.element(automaticOption).toBeVisible();
  await expect.element(mainOption).toBeVisible();
  await expect.element(remoteOption).toBeVisible();
});

it("selects the first matching base ref on Enter after searching", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.type(searchInput, "orphan");
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();
  const key = scopedThreadKey(context.threadRef);
  await vi.waitFor(() => {
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/orphan",
    });
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe("origin/orphan");
  });
});

it("drops the collapse and file tree buttons when every file is a hidden test", async () => {
  using context = setup("origin/orphan");
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: "diff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n@@ -1 +1 @@\n-before\n+after\n",
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  const collapse = screen.getByRole("button", { name: /^(Collapse|Expand) all files$/ });
  const tree = screen.getByRole("button", { name: /^(Show|Hide) file tree$/ });
  await expect.element(collapse).toBeVisible();
  await expect.element(tree).toBeVisible();
  const hideTests = screen.getByRole("button", { name: "Hide test files" });
  await userEvent.click(hideTests);
  await expect.element(collapse).not.toBeInTheDocument();
  await expect.element(tree).not.toBeInTheDocument();
  await userEvent.click(hideTests);
  await expect.element(collapse).toBeVisible();
  await expect.element(tree).toBeVisible();
});

it("hides Latest turn and the Turn submenu in the diff scope menu until a turn completes", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  const scopeButton = screen.getByRole("button", { name: "Diff scope: Changes" });
  await userEvent.click(scopeButton);
  await expect
    .element(page.getByRole("menuitemradio", { name: "Changes", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Latest turn", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitem", { name: "Turn", exact: true }))
    .not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  await userEvent.click(scopeButton);
  const latestTurnItem = page.getByRole("menuitemradio", { name: "Latest turn", exact: true });
  await expect.element(latestTurnItem).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Turn", exact: true })).toBeVisible();
  await userEvent.click(latestTurnItem);
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: Latest turn" }))
    .toBeVisible();

  // A thread without its own pick opens on the scope picked last.
  await act(async () => useDiffPanelStore.getState().removeThread(context.threadRef));
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), context.threadRef)).toEqual({
    kind: "latest-turn",
  });
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: Latest turn" }))
    .toBeVisible();
});

it.each([
  { scrolls: false, shown: "z.txt" },
  { scrolls: true, shown: "b.txt" },
])(
  "shows $shown once a picked file loads (user scrolled: $scrolls)",
  async ({ scrolls, shown }) => {
    using context = setup("origin/orphan");
    // Its own thread, because the panel restores where a thread's diff was last scrolled.
    // Its own file names too, because loaded patches are shared by path. Short, so no line
    // wraps in the narrow panel.
    const [first, last] = scrolls ? ["b.txt", "y.txt"] : ["a.txt", "z.txt"];
    const threadRef = { ...context.threadRef, threadId: ThreadId.make(`jump-${scrolls}`) };
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [first, last].map((path) => ({
        path,
        previousPath: null,
        additions: 200,
        deletions: 0,
      })),
    };
    const loaded = (path: string) =>
      AsyncResult.success({
        ...source,
        diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,200 @@\n${Array.from({ length: 200 }, (_, index) => `+${path} line ${index + 1}\n`).join("")}`,
      });
    const lastPatch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
      AsyncResult.initial(),
    );
    state.patchByPath.set(first, Atom.make(loaded(first)));
    state.patchByPath.set(last, lastPatch);
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, width: 900, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={threadRef}
            composerDraftTarget={threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const firstLine = screen.getByText(`${first} line 1`, { exact: true });
    await expect.element(firstLine).toBeInViewport();
    // The panel remembers an open file tree.
    const showTree = screen.getByRole("button", { name: "Show file tree" });
    if (showTree.query()) await userEvent.click(showTree);
    await userEvent.click(screen.getByRole("button", { name: `Jump to ${last}` }));
    if (scrolls) await userEvent.wheel(firstLine, { delta: { y: 1 } });
    await act(() => context.registry.set(lastPatch, loaded(last)));
    await expect.element(screen.getByText(`${shown} line 1`, { exact: true })).toBeInViewport();
  },
);

it("keeps the comparison inside a narrow panel", async () => {
  using context = setup("origin/orphan");
  const baseRef = "main-with-a-long-branch-name";
  state.previews.set(baseRef, Atom.make(AsyncResult.success(preview())));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, baseRef);
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, width: 380, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          mode="embedded"
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  const selector = screen.getByRole("combobox", { name: /Change comparison target/ });
  await expect.element(selector).toBeVisible();
  const comparison = selector.element().parentElement!;
  expect(selector.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    comparison.getBoundingClientRect().right,
  );
});

it("reopens at the line it was left on in a file past the first batch", async () => {
  using context = setup("origin/orphan");
  const metadata = preview();
  const lines = Array.from(
    { length: 1000 },
    (_, index) => `SELECT ${index + 1}${", wrapped".repeat((index % 6) * 6)};`,
  );
  const files = Array.from({ length: 6 }, (_, index) => ({
    path: `file-${index}.sql`,
    previousPath: null,
    additions: lines.length,
    deletions: 0,
  }));
  const source = { ...metadata.sources[0]!, files };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  for (const file of files) {
    const { path } = file;
    state.patchByPath.set(
      path,
      Atom.make(
        AsyncResult.success({
          ...source,
          files: [file],
          diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`,
        }),
      ),
    );
  }
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  const panel = () => (
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>
  );
  const scroller = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  const savedLine = () => {
    const file = [...document.querySelectorAll("diffs-container")].find((item) =>
      item.shadowRoot?.querySelector("[data-title]")?.textContent?.includes("file-5.sql"),
    );
    return file?.shadowRoot?.querySelector('[data-line="965"]') ?? null;
  };
  // From the edge of the sticky file header, or null while the line is not drawn.
  const lineOffset = () => {
    const row = savedLine();
    return row
      ? row.getBoundingClientRect().top - scroller().getBoundingClientRect().top - 32
      : null;
  };
  {
    await using _screen = await render(panel());
    await vi.waitFor(() => {
      const offset = lineOffset();
      if (offset === null) scroller().scrollTop = scroller().scrollHeight;
      else if (offset !== 0) scroller().scrollTop += offset;
      expect(offset).toBe(0);
    });
    // The viewer ignores the pointer while it scrolls, and the panel finds its top line by hit test.
    await vi.waitFor(() => {
      const row = savedLine()!;
      const { left, width, top } = row.getBoundingClientRect();
      const hit = (row.getRootNode() as ShadowRoot).elementFromPoint(left + width / 2, top + 1);
      expect(hit?.closest("[data-line]")).toBe(row);
    });
  }
  await using _reopened = await render(panel());
  await vi.waitFor(() => {
    const offset = lineOffset();
    expect(offset).not.toBeNull();
    expect(Math.abs(offset!)).toBeLessThan(20);
  });
});
