import { type ProjectMutation, ProjectMutationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type ServerRuntimeStartupError } from "../serverRuntimeStartup.ts";
import { WorkspacePathsError } from "../workspace/WorkspacePaths.ts";
import { type ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import {
  ProjectConflictError,
  ProjectInvalidError,
  ProjectNotEmptyError,
  ProjectOperationError,
  type ProjectService,
  type ProjectServiceError,
} from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
      });

    case "project.update":
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.workspaceRoot === undefined ? {} : { workspaceRoot: mutation.workspaceRoot }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
        ...(mutation.trackFolders === undefined ? {} : { trackFolders: mutation.trackFolders }),
        ...(mutation.untrackFolders === undefined
          ? {}
          : { untrackFolders: mutation.untrackFolders }),
        ...(mutation.pinned === undefined ? {} : { pinned: mutation.pinned }),
        ...(mutation.archived === undefined ? {} : { archived: mutation.archived }),
      });

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
        ...(mutation.expectedThreadIds === undefined
          ? {}
          : { expectedThreadIds: mutation.expectedThreadIds }),
        ...(mutation.snapshotSequence === undefined
          ? {}
          : { snapshotSequence: mutation.snapshotSequence }),
      });
  }
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations,
  clones: Pick<ProjectCloneTracker["Service"], "discard">,
  mutation: ProjectMutation,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation);
  return yield* projectMutationOperation(projects, mutation).pipe(
    Effect.tap(() => clones.discard(mutation.projectId)),
    Effect.uninterruptible,
  );
});

const isWorkspacePathsError = Schema.is(WorkspacePathsError);
const isProjectConflictError = Schema.is(ProjectConflictError);
const isProjectInvalidError = Schema.is(ProjectInvalidError);
const isProjectNotEmptyError = Schema.is(ProjectNotEmptyError);
const isProjectOperationError = Schema.is(ProjectOperationError);
const isPlatformError = Schema.is(
  Schema.Struct({
    reason: Schema.Struct({
      _tag: Schema.String,
      cause: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.String) })),
    }),
  }),
);

function describeFolderFailure(cause: unknown): string {
  if (!isPlatformError(cause)) return "";
  const code = cause.reason.cause?.code;
  if (cause.reason._tag === "PermissionDenied" || code === "EACCES" || code === "EPERM") {
    return ": the server does not have permission";
  }
  if (code === "ENOTDIR" || code === "EEXIST") return ": part of the path is a file, not a folder";
  if (code === "EROFS") return ": the disk is read-only";
  if (code === "ENOSPC") return ": the disk is full";
  return code === undefined ? "" : ` (${code})`;
}

function workspaceFailureMessage(error: WorkspacePathsError): string {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return `The folder does not exist: ${error.normalizedWorkspaceRoot}`;
    case "WorkspaceRootNotDirectoryError":
      return `This is a file, not a folder: ${error.normalizedWorkspaceRoot}`;
    case "WorkspaceRootCreateFailedError":
      return `Could not create the folder ${error.normalizedWorkspaceRoot}${describeFolderFailure(error.cause)}.`;
    case "WorkspaceRootStatFailedError":
      return `Could not open the folder ${error.normalizedWorkspaceRoot}${describeFolderFailure(error.cause)}.`;
    case "WorkspacePathOutsideRootError":
      return error.message;
  }
}

/**
 * Why a project change was refused, in words for the user; undefined when there is nothing to say.
 * `canReadPaths` is the caller's filesystem:read. Without it, neither the message nor the cause may
 * say how a path resolved on this machine or what is there.
 */
export function projectFailureReason(cause: unknown, canReadPaths: boolean): string | undefined {
  if (isProjectNotEmptyError(cause) || isProjectInvalidError(cause)) return cause.message;
  if (!canReadPaths) return undefined;
  if (isProjectConflictError(cause))
    return `This folder is already a project: ${cause.workspaceRoot}`;
  const pathsError = isProjectOperationError(cause) ? cause.cause : cause;
  return isWorkspacePathsError(pathsError) ? workspaceFailureMessage(pathsError) : undefined;
}

export function projectMutationError(
  mutation: ProjectMutation,
  cause: ProjectServiceError | ServerRuntimeStartupError,
  canReadPaths: boolean,
): ProjectMutationError {
  const message = projectFailureReason(cause, canReadPaths) ?? "Failed to mutate project.";
  return new ProjectMutationError({
    commandId: mutation.commandId,
    message,
    ...(canReadPaths ? { cause } : {}),
  });
}
