import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isUnrepresentablePickedProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { getLatestThreadForProject } from "@t3tools/client-runtime/state/thread-sort";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { newProjectId } from "../lib/utils";
import { readVisibleThreadShells, useProjects } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { useNewThreadHandler } from "./useHandleNewThread";
import { reportProjectFailure } from "./useProjectGroupUpdate";
import { useClientSettings } from "./useSettings";

export interface AddProjectAtPathInput {
  readonly environmentId: EnvironmentId;
  readonly rawCwd: string;
  readonly platform: string;
  readonly currentProjectCwd: string | null;
  /** A native or WSL picker returned this physical folder instead of typed text. */
  readonly pathSource?: "typed" | "picked";
}

export type AddProjectPathResolution =
  | { readonly kind: "path"; readonly cwd: string }
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly message: string };

export function resolveAddProjectPath(
  input: Pick<AddProjectAtPathInput, "rawCwd" | "platform" | "currentProjectCwd" | "pathSource">,
): AddProjectPathResolution {
  // The trimmed path would name the folder's sibling and open or create the wrong project.
  if (
    input.pathSource === "picked" &&
    isUnrepresentablePickedProjectPath(input.rawCwd, input.platform)
  ) {
    return {
      kind: "invalid",
      message: m(
        msg(
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
        ),
      ),
    };
  }
  const trimmed = input.rawCwd.trim();
  if (isUnsupportedWindowsProjectPath(trimmed, input.platform)) {
    return {
      kind: "invalid",
      message: m(msg("Windows-style paths are only supported on Windows.")),
    };
  }
  if (isExplicitRelativeProjectPath(trimmed) && !input.currentProjectCwd) {
    return { kind: "invalid", message: m(msg("Relative paths require an active project.")) };
  }
  const cwd = resolveProjectPathForDispatch(input.rawCwd, input.currentProjectCwd, input.platform);
  return cwd.length === 0 ? { kind: "empty" } : { kind: "path", cwd };
}

function toastError(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function errorDescription(error: unknown) {
  return error instanceof Error ? error.message : m(msg("An error occurred."));
}

interface ProjectAdd {
  /** The page the folder was last submitted from. */
  pathname: string;
}

const pendingAdds = new Map<
  string,
  { readonly add: ProjectAdd; readonly result: Promise<boolean> }
>();
let latestAdd: ProjectAdd | null = null;

/**
 * Adds the folder at a path as a project, or reopens the project already there, then opens a thread
 * in it unless the user has moved to another page or submitted another folder meanwhile. Resolves
 * true once the user has landed somewhere.
 */
export function useAddProjectAtPath() {
  const router = useRouter();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const sortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const handleNewThread = useNewThreadHandler();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    label: "project unarchive",
  });

  return async (input: AddProjectAtPathInput): Promise<boolean> => {
    const environment = environments.find(
      (candidate) => candidate.environmentId === input.environmentId,
    );
    if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
      toastError(
        m(msg("Environment unavailable")),
        environment?.label == null
          ? m(msg("The selected environment is not connected."))
          : m(msg("{environment} is not connected.", { environment: environment.label })),
      );
      return false;
    }

    const resolution = resolveAddProjectPath(input);
    if (resolution.kind === "invalid") {
      toastError(m(msg("Failed to add project")), resolution.message);
      return false;
    }
    if (resolution.kind === "empty") return false;
    const { cwd } = resolution;

    const existing = findProjectByPath(
      projects.filter((project) => project.environmentId === input.environmentId),
      cwd,
    );
    if (existing) {
      latestAdd = null;
      // Adding an archived project's folder again brings the project back.
      if (existing.archivedAt != null) {
        void updateProject({
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        }).then((result) => reportProjectFailure(m(msg("Failed to unarchive project")), result));
      }
      const latestThread = getLatestThreadForProject(
        readVisibleThreadShells().filter(
          (thread) => thread.environmentId === existing.environmentId,
        ),
        existing.id,
        sortOrder,
      );
      if (latestThread && latestThread.settledOverride !== "settled") {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
        return true;
      }
      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(existing.environmentId, existing.id)),
      );
      if (navigationResult._tag === "Failure") {
        toastError(
          m(msg("Failed to open project")),
          errorDescription(squashAtomCommandFailure(navigationResult)),
        );
        return false;
      }
      return true;
    }

    if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
      toastError(m(msg("Cannot add project")), m(msg("This connection cannot add projects.")));
      return false;
    }
    const pathname = router.latestLocation.pathname;
    const addKey = JSON.stringify([input.environmentId, cwd]);
    const pending = pendingAdds.get(addKey);
    if (pending) {
      // Another create would fail on the folder the pending one claimed.
      pending.add.pathname = pathname;
      latestAdd = pending.add;
      return pending.result;
    }
    const add: ProjectAdd = { pathname };
    latestAdd = add;
    const createAndOpen = async () => {
      const projectId = newProjectId();
      const createResult = await createProject({
        environmentId: input.environmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(cwd),
          workspaceRoot: cwd,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: null,
        },
      });
      if (createResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(createResult)) {
          toastError(
            m(msg("Failed to add project")),
            errorDescription(squashAtomCommandFailure(createResult)),
          );
        }
        return false;
      }
      if (latestAdd !== add) return false;
      if (router.latestLocation.pathname !== add.pathname) return true;

      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(input.environmentId, projectId)),
      );
      if (navigationResult._tag === "Failure") {
        toastError(
          m(msg("Failed to add project")),
          errorDescription(squashAtomCommandFailure(navigationResult)),
        );
        return false;
      }
      return true;
    };
    const result = createAndOpen().finally(() => pendingAdds.delete(addKey));
    pendingAdds.set(addKey, { add, result });
    return result;
  };
}
