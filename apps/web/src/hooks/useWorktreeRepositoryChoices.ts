import {
  worktreeRepositoryChoices,
  type WorktreeRepositoryChoice,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { useDocumentReturn } from "~/hooks/useDocumentReturn";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

interface WorktreeRepositoryChoices {
  /** The project's tracked Git folders. Null while they load or when they cannot be read. */
  readonly choices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  /** Whether a worktree thread has a repository to work in besides the project folder. */
  readonly tracksGitRepositories: boolean;
  readonly refresh: (() => void) | null;
}

const NO_TRACKED_FOLDERS: WorktreeRepositoryChoices = Object.freeze({
  choices: Object.freeze([]),
  tracksGitRepositories: false,
  refresh: null,
});

/**
 * The tracked Git folders a new worktree thread of this project can take. A project that tracks
 * no folders asks the server nothing. With `revalidateOnReturn`, the folders are read again when
 * the user returns while none offers a worktree yet, as one can gain its first commit outside the app.
 */
export function useWorktreeRepositoryChoices(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "trackedFolders"
  > | null,
  options?: { readonly revalidateOnReturn?: boolean },
): WorktreeRepositoryChoices {
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const folders = useEnvironmentQuery(
    project !== null && tracksFolders
      ? filesystemEnvironment.listFolders({
          environmentId: project.environmentId,
          input: { projectId: project.id },
        })
      : null,
  );
  // Also while the first read is in flight: its answer may predate the repository.
  const awaitsChoice =
    project !== null &&
    tracksFolders &&
    options?.revalidateOnReturn === true &&
    (folders.data === null ||
      worktreeRepositoryChoices({
        folders: folders.data.folders,
        projectRoot: project.workspaceRoot,
      }).length === 0);
  useDocumentReturn(awaitsChoice, folders.refresh);
  if (project === null || !tracksFolders) return NO_TRACKED_FOLDERS;
  if (folders.data === null) {
    // Unknown, whether loading or unreadable: the server decides, so a worktree send it cannot
    // serve fails there and never runs in the original checkouts.
    return { choices: null, tracksGitRepositories: true, refresh: folders.refresh };
  }
  const choices = worktreeRepositoryChoices({
    folders: folders.data.folders,
    projectRoot: project.workspaceRoot,
  });
  return { choices, tracksGitRepositories: choices.length > 0, refresh: folders.refresh };
}
