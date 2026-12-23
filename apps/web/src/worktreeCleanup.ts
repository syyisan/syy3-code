import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { VcsStatusLocalResult, WorkspaceTaskFolderResult } from "@t3tools/contracts";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { msg } from "gt-react";

import { getActiveLocale, m } from "./i18n/messages";
import type { Project, ThreadShell } from "./types";

const LOSS_CHECK_TIMEOUT_MS = 3_000;

export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "worktreePath">>,
  threadId: ThreadShell["id"],
  projects: ReadonlyArray<Pick<Project, "workspaceRoot">> = [],
): string | null {
  const targetThread = threads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = targetThread.worktreePath?.trim();
  if (!targetWorktreePath) {
    return null;
  }

  // Confirming deletion force-removes the folder, including any project or
  // other thread's checkout inside it.
  const isShared =
    threads.some(
      (thread) =>
        thread.id !== threadId &&
        thread.worktreePath !== null &&
        isSameOrInsideProjectPath(targetWorktreePath, thread.worktreePath),
    ) ||
    projects.some((project) =>
      isSameOrInsideProjectPath(targetWorktreePath, project.workspaceRoot),
    );

  return isShared ? null : targetWorktreePath;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}

/**
 * What force-removing the worktree would lose, as lines for its confirmation. Reads every checkout
 * now, and names one it cannot read in time instead of letting it pass for clean. Ignored files
 * are not reported: Git status leaves them out, and nearly every worktree has some.
 */
export async function describeWorktreeLosses(input: {
  readonly worktreePath: string;
  readonly projectRoot: string;
  readonly loadTaskFolder: (
    worktreePath: string,
    call: { readonly signal: AbortSignal },
  ) => Promise<AtomCommandResult<WorkspaceTaskFolderResult, unknown>>;
  readonly readStatus: (
    cwd: string,
    call: { readonly signal: AbortSignal },
  ) => Promise<
    AtomCommandResult<
      Pick<VcsStatusLocalResult, "isRepo" | "refName" | "hasWorkingTreeChanges" | "workingTree">,
      unknown
    >
  >;
}): Promise<string[]> {
  const { worktreePath } = input;
  const projectName = formatWorktreePathForDisplay(input.projectRoot);
  const call = { signal: AbortSignal.timeout(LOSS_CHECK_TIMEOUT_MS) };
  const changed: string[] = [];
  const detached: string[] = [];
  const unchecked: string[] = [];

  const found = await input.loadTaskFolder(worktreePath, call);
  const taskFolder = found._tag === "Success" ? found.value.taskFolder : null;
  const repositories = taskFolder?.repositories ?? [];
  // The server removes a repository's own worktree alone, and the whole task folder otherwise.
  const alone = repositories.find((repository) => repository.worktreePath === worktreePath);
  const checkouts = alone
    ? [{ name: alone.name, path: worktreePath }]
    : [
        ...(taskFolder?.projectIsWorktree === false
          ? []
          : [{ name: projectName, path: taskFolder?.projectPath ?? worktreePath }]),
        ...repositories.map(({ name, worktreePath: path }) => ({ name, path })),
      ];
  // Git cannot say which files in a plain project folder exist only there; the server says if any do.
  const projectUnreadable =
    found._tag === "Failure" ||
    (!alone && taskFolder?.projectIsWorktree === false && found.value.projectHasOwnFiles !== false);
  if (projectUnreadable) unchecked.push(projectName);

  const slashed = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const nested = new Set(repositories.map((repository) => slashed(repository.worktreePath)));
  const statuses = await Promise.all(
    checkouts.map(async (checkout) => ({
      ...checkout,
      result: await input.readStatus(checkout.path, call),
    })),
  );
  for (const { name, path, result } of statuses) {
    if (result._tag === "Failure" || !result.value.isRepo) {
      if (!unchecked.includes(name)) unchecked.push(name);
      continue;
    }
    const { refName, hasWorkingTreeChanges, workingTree } = result.value;
    // A repository nested in the project's checkout is an untracked folder to it.
    const onlyNested =
      workingTree.files.length > 0 &&
      workingTree.files.every((file) => nested.has(slashed(`${path}/${file.path}`)));
    if (hasWorkingTreeChanges && !onlyNested) changed.push(name);
    // The branch outlives the worktree and keeps its commits; a detached HEAD does not.
    if (refName === null) detached.push(name);
  }

  const list = (names: ReadonlyArray<string>) =>
    new Intl.ListFormat(getActiveLocale(), { type: "conjunction" }).format(names);
  return [
    ...(changed.length > 0
      ? [
          m(
            msg(
              "Uncommitted changes and untracked files in {repositories} will be permanently deleted.",
              { repositories: list(changed) },
            ),
          ),
        ]
      : []),
    ...(detached.length > 0
      ? [
          m(
            msg("Not on a branch: {repositories}. Commits made there may be permanently lost.", {
              repositories: list(detached),
            }),
          ),
        ]
      : []),
    ...(unchecked.length > 0
      ? [
          m(
            msg(
              "Could not check {repositories} for local changes. Any there will be permanently deleted.",
              { repositories: list(unchecked) },
            ),
          ),
        ]
      : []),
  ];
}
