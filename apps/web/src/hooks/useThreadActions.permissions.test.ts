import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useDiffPanelStore } from "../diffPanelStore";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";
import {
  readThreadDetailsExpanded,
  removeThreadDetailsExpanded,
  setThreadDetailsExpanded,
} from "../threadDetailsExpandedStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  serverConfig: { shellThreadFamilies: false },
  familyLookupFails: false,
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent: "fork" | "subagent" | null;
      rootThreadId: ThreadId;
      sideChat?: boolean;
    };
    session: { status: "ready" | "stopped" } | null;
    runtime?: null;
    latestTurn: null;
  }[],
  archivedThreads: [] as ReturnType<typeof archivedShell>[],
  projects: [] as { environmentId: EnvironmentId; id: ProjectId; workspaceRoot: string }[],
  archivedProjects: [] as { environmentId: EnvironmentId; id: ProjectId; workspaceRoot: string }[],
  familyThreads: [] as {
    id: ThreadId;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent?: "fork" | "subagent" | null;
      sideChat?: boolean;
    };
  }[],
  worktreeThreadIds: [] as ThreadId[],
  requests: [] as { action: string; environmentId: string; input: { threadId?: string } }[],
  localEffects: [] as string[],
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  toasts: [] as string[],
  toastDescriptions: [] as unknown[],
  removeWorktreeError: null as Error | null,
  afterRequest: undefined as ((action: string) => void) | undefined,
  onArchivedSnapshotRead: undefined as (() => void) | undefined,
  archivedSnapshotFails: false,
  sessionLookupFails: false,
  taskFolder: null as object | null,
  taskFolderLookupFails: false,
  projectHasOwnFiles: undefined as boolean | undefined,
  /** By checkout path; one that is absent is clean, and `null` cannot be read. */
  statuses: new Map<string, object | null>(),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    state: { location: { href: "/" }, matches: [] },
    history: { subscribe: () => () => {} },
    navigate: async () => {},
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: { environmentId: string; input: { threadId?: string; cwd?: string } }) => {
      if (action === "refreshLocalStatusForPicker") {
        const status = state.statuses.get(request.input.cwd!);
        return status === null
          ? AsyncResult.failure(Cause.fail(new Error("Status failed")))
          : AsyncResult.success({
              isRepo: true,
              refName: "feature",
              hasWorkingTreeChanges: false,
              workingTree: { files: [] },
              ...status,
            });
      }
      state.requests.push({ action, ...request });
      const scope =
        action === "removeWorktree" ? AuthSourceControlWriteScope : AuthOrchestrationOperateScope;
      if (!state.scopes.get(request.environmentId)?.has(scope)) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      if (action === "removeWorktree" && state.removeWorktreeError) {
        return AsyncResult.failure(Cause.fail(state.removeWorktreeError));
      }
      state.afterRequest?.(action);
      return AsyncResult.success(undefined);
    },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (family: unknown) => async (environmentId: string) =>
    family === "threadFamily"
      ? state.familyLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Family lookup failed")))
        : AsyncResult.success({ threads: state.familyThreads })
      : family === "worktreeThreadIds"
        ? AsyncResult.success({ threadIds: state.worktreeThreadIds })
        : family === "archivedShellSnapshot"
          ? (() => {
              state.onArchivedSnapshotRead?.();
              return state.archivedSnapshotFails
                ? AsyncResult.failure(Cause.fail(new Error("Archived snapshot lookup failed")))
                : AsyncResult.success({
                    threads: state.archivedThreads,
                    projects: [...state.projects, ...state.archivedProjects],
                  });
            })()
          : family === "taskFolder"
            ? state.taskFolderLookupFails
              ? AsyncResult.failure(Cause.fail(new Error("Task folder lookup failed")))
              : AsyncResult.success({
                  taskFolder: state.taskFolder,
                  projectHasOwnFiles: state.projectHasOwnFiles,
                })
            : state.sessionLookupFails
              ? AsyncResult.failure(Cause.fail(new Error("Session lookup failed")))
              : AsyncResult.success({
                  authenticated: true,
                  scopes: [...(state.scopes.get(environmentId) ?? [])],
                  auth: { serverUpdateScope: "environment:maintain" },
                }),
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: {
    archivedShellSnapshot: "archivedShellSnapshot",
    threadFamily: "threadFamily",
    worktreeThreadIds: "worktreeThreadIds",
  },
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.serverConfig]])),
  };
});
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "reorderPin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: {
    removeWorktree: "removeWorktree",
    refreshStatus: "refreshStatus",
    refreshLocalStatusForPicker: "refreshLocalStatusForPicker",
  },
}));
vi.mock("../state/filesystem", () => ({ filesystemEnvironment: { taskFolder: "taskFolder" } }));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
  readProjects: () => state.projects,
  readDelegatedUnderParent: () => new Set(),
}));
vi.mock("../components/Sidebar.logic", () => ({
  getFallbackThreadIdAfterDelete: () => null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: (ref: ScopedThreadRef) =>
        state.localEffects.push(`clear-draft:${ref.threadId}`),
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../terminalUiStateStore", () => ({
  useTerminalUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      clearTerminalUiState: () => state.localEffects.push("clear-terminal-ui"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
  readArchivedThreadShell: (ref: ScopedThreadRef) =>
    state.archivedThreads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readArchivedThreadShells: (environmentId: EnvironmentId) =>
    state.archivedThreads.filter((thread) => thread.environmentId === environmentId),
  readArchivedProject: () => null,
  readArchivedProjects: (environmentId: EnvironmentId) =>
    state.archivedProjects.filter((project) => project.environmentId === environmentId),
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: (ref: ScopedThreadRef) =>
    state.localEffects.push(`release-uploads:${ref.threadId}`),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => null,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string; description?: unknown }) => {
      state.toastDescriptions.push(toast.description);
      if (toast.title) state.toasts.push(toast.title);
    },
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
      confirmThreadDelete: true,
      confirmThreadUnpin: true,
    }),
}));

import { useThreadActions } from "./useThreadActions";

function seedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().show(ref);
  useDiffPanelStore.getState().selectGitScope(ref, "branch");
  usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab"));
  setThreadDetailsExpanded(ref, "pullRequests", true);
}

function threadPanelStatePresence(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  return {
    rightPanel: key in useRightPanelStore.getState().byThreadKey,
    diffPanel: key in useDiffPanelStore.getState().byThreadKey,
    miniPlayer: key in usePreviewMiniPlayerStore.getState().byThreadKey,
    threadDetailsExpanded: readThreadDetailsExpanded(ref, "pullRequests"),
  };
}
const panelStateKept = {
  rightPanel: true,
  diffPanel: true,
  miniPlayer: true,
  threadDetailsExpanded: true,
};
const panelStateCleared = {
  rightPanel: false,
  diffPanel: false,
  miniPlayer: false,
  threadDetailsExpanded: false,
};

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
  {
    name: "reorderPin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.reorderPinnedThread(ref, "b"),
  },
] as const;

function archivedShell(
  id: ThreadId,
  worktreePath: string,
  lineage?: {
    parentThreadId: ThreadId | null;
    relationshipToParent: "fork" | "subagent" | null;
    rootThreadId: ThreadId;
    sideChat?: boolean;
  },
) {
  return {
    environmentId: secondary,
    id,
    projectId: ProjectId.make("project"),
    title: "Archived worktree thread",
    worktreePath,
    lineage: lineage ?? { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    session: null,
    runtime: null,
    latestTurn: null,
  };
}

beforeEach(() => {
  state.serverConfig.shellThreadFamilies = false;
  state.familyLookupFails = false;
  state.toastDescriptions = [];
  state.removeWorktreeError = null;
  state.familyThreads = [];
  state.worktreeThreadIds = [];
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: target.threadId },
      session: null,
      latestTurn: null,
    },
  ];
  state.archivedThreads = [];
  state.projects = [];
  state.archivedProjects = [];
  state.requests = [];
  state.localEffects = [];
  state.confirm.mockReset().mockResolvedValue(true);
  state.toasts = [];
  state.afterRequest = undefined;
  state.onArchivedSnapshotRead = undefined;
  state.archivedSnapshotFails = false;
  state.sessionLookupFails = false;
  state.taskFolder = null;
  state.taskFolderLookupFails = false;
  state.projectHasOwnFiles = undefined;
  state.statuses = new Map();
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState(), true);
  removeThreadDetailsExpanded(target);
  removeThreadDetailsExpanded(scopeThreadRef(secondary, ThreadId.make("side-chat")));
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)("$name rechecks a retained callback after revocation", async ({ run }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const actions = useThreadActions();
    state.scopes.get(secondary)!.clear();
    await run(actions, target);
    expect(state.requests).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s blocks a forbidden confirmation",
    async (action) => {
      await useThreadActions()[action](target);
      expect(state.confirm).not.toHaveBeenCalled();
      expect(state.requests).toEqual([]);
    },
  );

  it.each(["confirmAndDeleteThread", "confirmAndUnpinThread"] as const)(
    "%s rechecks after the confirmation",
    async (action) => {
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      const confirmation = deferred<boolean>();
      state.confirm.mockReturnValue(confirmation.promise);
      const result = useThreadActions()[action](target);
      expect(state.confirm).toHaveBeenCalledOnce();
      state.scopes.get(secondary)!.clear();
      confirmation.resolve(true);
      await result;
      expect(state.requests).toEqual([]);
      expect(state.localEffects).toEqual([]);
    },
  );

  it("names an archived thread in its delete confirmation and preserves it on cancel", async () => {
    state.threads = [];
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue(false);
    await useThreadActions().confirmAndDeleteThread(target, "Archived release notes");
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Delete thread "Archived release notes"?'),
      { variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("deletes an archived thread only with its own environment's grant", async () => {
    state.serverConfig.shellThreadFamilies = true;
    state.familyThreads = [
      {
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: target.threadId, sideChat: true },
      },
      { id: ThreadId.make("fork"), lineage: { parentThreadId: target.threadId } },
      {
        id: ThreadId.make("other-side-chat"),
        lineage: { parentThreadId: ThreadId.make("other-parent"), sideChat: true },
      },
    ];
    state.threads = [];
    const sideChatRef = scopeThreadRef(secondary, ThreadId.make("side-chat"));
    seedThreadPanelState(target);
    setThreadDetailsExpanded(sideChatRef, "pullRequests", true);
    const actions = useThreadActions();
    await actions.deleteThread(target);
    expect(state.requests).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
    expect(readThreadDetailsExpanded(sideChatRef, "pullRequests")).toBe(true);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
    expect(readThreadDetailsExpanded(sideChatRef, "pullRequests")).toBe(false);
    expect(state.localEffects).toEqual([
      "release-uploads:thread",
      "clear-draft:thread",
      "release-uploads:side-chat",
      "clear-draft:side-chat",
      "refresh-archive",
      "clear-terminal-ui",
    ]);
    expect(state.localEffects).not.toContain("clear-draft:fork");
    expect(state.localEffects).not.toContain("clear-draft:other-side-chat");

    // The family read only finds drafts to clear; it never blocks the delete.
    state.familyLookupFails = true;
    state.requests = [];
    state.localEffects = [];
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(state.localEffects).toContain("clear-draft:thread");
  });

  it("stops before delete and local cleanup when permission is revoked during session stop", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.session = { status: "ready" };
    state.afterRequest = () => state.scopes.get(secondary)!.clear();
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Failure");
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession"]);
    expect(state.localEffects).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
  });

  it.each([
    { reason: "without source-control permission", sessionLookupFails: false },
    { reason: "when the permission lookup fails", sessionLookupFails: true },
  ])("deletes a worktree thread and keeps its worktree $reason", async ({ sessionLookupFails }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.sessionLookupFails = sessionLookupFails;
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(state.localEffects).toContain("clear-terminal-ui");
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
  });

  function seedWorktreeThread(
    children: ReadonlyArray<{
      id: ThreadId;
      parentId?: ThreadId;
      relationship: "fork" | "subagent";
      sideChat?: boolean;
    }> = [],
  ) {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    for (const child of children) {
      state.threads.push({
        ...state.threads[0]!,
        id: child.id,
        lineage: {
          parentThreadId: child.parentId ?? target.threadId,
          relationshipToParent: child.relationship,
          rootThreadId: target.threadId,
          ...(child.sideChat ? { sideChat: true } : {}),
        },
      });
    }
  }

  async function expectWorktreeDelete(
    expected: "removed" | "kept",
    source: "live" | "archived" = "live",
  ) {
    state.confirm.mockClear();
    state.requests = [];
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).toHaveBeenCalledTimes(expected === "removed" ? 1 : 0);
    expect(state.requests.map((request) => request.action)).toEqual([
      ...(source === "live" ? ["stopSession"] : []),
      "delete",
      ...(expected === "removed" ? ["removeWorktree", "refreshStatus"] : []),
    ]);
  }

  it("names Git's reason, not the operation and folder, when the worktree stays", async () => {
    seedWorktreeThread();
    state.confirm.mockResolvedValue(true);
    state.removeWorktreeError = new GitCommandError({
      operation: "GitVcsDriver.removeWorktree",
      command: "git worktree remove",
      cwd: "/repo",
      detail: "The worktree is locked.",
    });
    await useThreadActions().deleteThread(target);
    expect(state.toastDescriptions).toEqual(["Could not remove thread. The worktree is locked."]);
  });

  it("offers to delete the worktree that only its side chats and subagents share", async () => {
    const sideChatId = ThreadId.make("side-chat");
    const subagentId = ThreadId.make("subagent");
    seedWorktreeThread([
      { id: sideChatId, relationship: "fork", sideChat: true },
      { id: subagentId, relationship: "subagent" },
      { id: ThreadId.make("nested-subagent"), parentId: subagentId, relationship: "subagent" },
      {
        id: ThreadId.make("nested-side-chat"),
        parentId: subagentId,
        relationship: "fork",
        sideChat: true,
      },
    ]);
    const sideChatRef = scopeThreadRef(secondary, sideChatId);
    setThreadDetailsExpanded(sideChatRef, "issues", true);
    await expectWorktreeDelete("removed");
    expect(readThreadDetailsExpanded(sideChatRef, "issues")).toBe(false);
  });

  const dirty = (...paths: string[]) => ({
    hasWorkingTreeChanges: true,
    workingTree: { files: paths.map((path) => ({ path, insertions: 0, deletions: 0 })) },
  });
  const taskFolder = (root: string, separator: string, projectIsWorktree: boolean) => {
    const projectPath = `${root}${separator}app`;
    return {
      root,
      projectPath,
      projectIsWorktree,
      repositories: ["one", "two"].map((name) => ({
        name,
        repositoryPath: `/project/${name}`,
        worktreePath: `${projectPath}${separator}${name}`,
      })),
    };
  };
  const LOST = (names: string) =>
    `Uncommitted changes and untracked files in ${names} will be permanently deleted.`;
  const UNCHECKED = (names: string) =>
    `Could not check ${names} for local changes. Any there will be permanently deleted.`;
  const DETACHED = (names: string) =>
    `Not on a branch: ${names}. Commits made there may be permanently lost.`;

  it.each<{
    name: string;
    worktreePath?: string;
    taskFolder?: object;
    taskFolderLookupFails?: boolean;
    projectHasOwnFiles?: boolean;
    statuses?: Record<string, object | null>;
    warnings: string[];
  }>([
    { name: "a clean worktree", warnings: [] },
    {
      name: "a worktree with changes",
      statuses: { "/worktrees/thread": dirty("notes.md") },
      warnings: [LOST("project")],
    },
    {
      name: "a worktree whose status cannot be read",
      statuses: { "/worktrees/thread": null },
      warnings: [UNCHECKED("project")],
    },
    {
      name: "a worktree Git does not recognize",
      statuses: { "/worktrees/thread": { isRepo: false, refName: null } },
      warnings: [UNCHECKED("project")],
    },
    {
      name: "a worktree on no branch",
      statuses: { "/worktrees/thread": { refName: null } },
      warnings: [DETACHED("project")],
    },
    {
      name: "a worktree whose repositories cannot be listed",
      taskFolderLookupFails: true,
      warnings: [UNCHECKED("project")],
    },
    {
      name: "a task folder, naming each repository by what happens to it",
      worktreePath: "/tasks/t/app",
      taskFolder: taskFolder("/tasks/t", "/", true),
      statuses: {
        "/tasks/t/app": dirty("one/", "two", "notes.md"),
        "/tasks/t/app/one": dirty("a.ts"),
        "/tasks/t/app/two": null,
      },
      warnings: [LOST("project and one"), UNCHECKED("two")],
    },
    {
      name: "a clean Windows task folder whose project sees only the repositories inside it",
      worktreePath: "C:\\tasks\\t\\app",
      taskFolder: taskFolder("C:\\tasks\\t", "\\", true),
      statuses: { "C:\\tasks\\t\\app": dirty("one/", "two/") },
      warnings: [],
    },
    {
      name: "a task folder whose project is a plain folder the server did not describe",
      worktreePath: "/tasks/t/app",
      taskFolder: taskFolder("/tasks/t", "/", false),
      warnings: [UNCHECKED("project")],
    },
    {
      name: "a task folder whose plain project folder has files of its own",
      worktreePath: "/tasks/t/app",
      taskFolder: taskFolder("/tasks/t", "/", false),
      projectHasOwnFiles: true,
      warnings: [UNCHECKED("project")],
    },
    {
      name: "a task folder whose plain project folder has nothing of its own",
      worktreePath: "/tasks/t/app",
      taskFolder: taskFolder("/tasks/t", "/", false),
      projectHasOwnFiles: false,
      statuses: { "/tasks/t/app/one": dirty("a.ts") },
      warnings: [LOST("one")],
    },
    {
      name: "one repository of a task folder, which is removed alone",
      worktreePath: "/tasks/t/app/one",
      taskFolder: taskFolder("/tasks/t", "/", true),
      statuses: {
        "/tasks/t/app/one": dirty("a.ts"),
        "/tasks/t/app/two": dirty("b.ts"),
      },
      warnings: [LOST("one")],
    },
  ])("warns what deleting $name loses", async (scenario) => {
    seedWorktreeThread();
    state.threads[0]!.worktreePath = scenario.worktreePath ?? "/worktrees/thread";
    state.taskFolder = scenario.taskFolder ?? null;
    state.projectHasOwnFiles = scenario.projectHasOwnFiles;
    state.taskFolderLookupFails = scenario.taskFolderLookupFails ?? false;
    state.statuses = new Map(Object.entries(scenario.statuses ?? {}));
    await expectWorktreeDelete("removed");
    const lines = state.confirm.mock.calls[0]![0].split("\n");
    expect(lines.slice(3, -1).filter(Boolean)).toEqual(scenario.warnings);
    expect(lines.at(-1)).toBe("Delete the worktree too?");
  });

  it("warns once when the selected threads that share a worktree are deleted together", async () => {
    const other = ThreadId.make("other");
    seedWorktreeThread([{ id: other, relationship: "fork" }]);
    state.statuses.set("/worktrees/thread", dirty("notes.md"));
    const deletedThreadKeys = new Set([
      scopedThreadKey({ environmentId: secondary, threadId: other }),
    ]);
    await useThreadActions().deleteThread(target, { deletedThreadKeys });
    expect(state.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(LOST("project")),
      { variant: "destructive" },
    );
  });

  it("offers to delete the worktree when idle subagents are omitted from the shell, and keeps it if family lookup fails", async () => {
    state.serverConfig.shellThreadFamilies = true;
    seedWorktreeThread();
    const subagentId = ThreadId.make("idle-subagent");
    const nestedId = ThreadId.make("idle-nested-subagent");
    state.worktreeThreadIds = [target.threadId, subagentId, nestedId];
    state.familyThreads = [
      {
        id: subagentId,
        lineage: { parentThreadId: target.threadId, relationshipToParent: "subagent" },
      },
      {
        id: nestedId,
        lineage: { parentThreadId: subagentId, relationshipToParent: "subagent" },
      },
    ];
    await expectWorktreeDelete("removed");

    state.familyLookupFails = true;
    await expectWorktreeDelete("kept");
  });

  it("keeps the worktree when a regular fork child shares it", async () => {
    seedWorktreeThread([{ id: ThreadId.make("fork"), relationship: "fork" }]);
    await expectWorktreeDelete("kept");
  });

  it("clears the drafts of the side chats deleted with it", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const parent = state.threads[0]!;
    state.threads.push(
      {
        ...parent,
        id: ThreadId.make("side-chat"),
        lineage: { ...parent.lineage, parentThreadId: parent.id, sideChat: true },
      },
      {
        ...parent,
        id: ThreadId.make("fork"),
        lineage: { ...parent.lineage, parentThreadId: parent.id },
      },
    );
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.localEffects).toEqual(
      expect.arrayContaining(["release-uploads:side-chat", "clear-draft:side-chat"]),
    );
    expect(state.localEffects).not.toContain("clear-draft:fork");
  });

  it("does not request worktree removal after its grant is revoked during delete", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.afterRequest = () => state.scopes.get(secondary)!.delete(AuthSourceControlWriteScope);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await useThreadActions().deleteThread(target);
      expect(result._tag).toBe("Success");
      expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
      expect(state.toasts).toContain("Failed to delete worktree");
      expect(state.localEffects).toContain("clear-terminal-ui");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("offers to delete an exclusive worktree when deleting an archived thread", async () => {
    state.threads = [];
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.archivedThreads = [archivedShell(target.threadId, "/worktrees/archived-thread")];

    expect(
      (await useThreadActions().confirmAndDeleteThread(target, "Archived worktree thread"))._tag,
    ).toBe("Success");
    expect(state.confirm).toHaveBeenCalledTimes(2);
    expect(state.confirm).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("Delete the worktree too?"),
      { variant: "destructive" },
    );
    expect(state.requests.map((request) => request.action)).toEqual([
      "delete",
      "removeWorktree",
      "refreshStatus",
    ]);
  });

  it("keeps an archived thread's worktree when another thread or project uses it", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    const archivedTarget = archivedShell(target.threadId, "/worktrees/archived-shared");

    // Another archived thread inside the worktree keeps it.
    state.threads = [];
    state.archivedThreads = [
      archivedTarget,
      archivedShell(ThreadId.make("other-archived"), "/worktrees/archived-shared/nested"),
    ];
    await expectWorktreeDelete("kept", "archived");

    // A project rooted inside the worktree keeps it.
    state.archivedThreads = [archivedTarget];
    const nestedProject = {
      environmentId: secondary,
      id: ProjectId.make("nested-project"),
      workspaceRoot: "/worktrees/archived-shared/subproject",
    };
    state.projects = [nestedProject];
    await expectWorktreeDelete("kept", "archived");

    // Without shellThreadFamilies, a failed fresh archived snapshot lookup keeps the worktree.
    state.projects = [];
    state.archivedSnapshotFails = true;
    await expectWorktreeDelete("kept", "archived");
    state.archivedSnapshotFails = false;

    // Without shellThreadFamilies, a thread unarchived while the post-delete archived snapshot
    // is in flight still keeps the worktree.
    state.requests = [];
    let archiveReads = 0;
    state.onArchivedSnapshotRead = () => {
      archiveReads += 1;
      if (archiveReads === 2) {
        state.threads = [
          archivedShell(ThreadId.make("unarchived-occupant"), "/worktrees/archived-shared"),
        ];
      }
    };
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.requests.map((request) => request.action)).toEqual(["delete"]);
    state.onArchivedSnapshotRead = undefined;
    state.threads = [];

    // With shellThreadFamilies, an archived side chat cascades so the worktree can be deleted,
    // while another occupant from the server keeps it.
    state.serverConfig.shellThreadFamilies = true;
    const archivedSideChatId = ThreadId.make("archived-side-chat");
    state.archivedThreads = [
      archivedTarget,
      archivedShell(archivedSideChatId, "/worktrees/archived-shared", {
        parentThreadId: target.threadId,
        relationshipToParent: "fork",
        rootThreadId: target.threadId,
        sideChat: true,
      }),
    ];
    state.worktreeThreadIds = [target.threadId, archivedSideChatId];
    await expectWorktreeDelete("removed", "archived");

    state.worktreeThreadIds = [target.threadId, ThreadId.make("other-occupant")];
    await expectWorktreeDelete("kept", "archived");

    // With shellThreadFamilies, a project that only exists in the archived snapshot keeps it.
    state.worktreeThreadIds = [target.threadId, archivedSideChatId];
    state.archivedProjects = [nestedProject];
    await expectWorktreeDelete("kept", "archived");
  });
});
