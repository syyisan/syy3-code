import * as NodeUtil from "node:util";

import { type ProjectSettingsOverrides } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";

export function deletedProjectOverridePatch(entry: ProjectSettingsOverrides | undefined) {
  // Keep cleanup policy for deleted threads; the merge keeps these other keys when they are omitted.
  return entry?.worktreeCleanup !== undefined
    ? {
        worktreeCleanup: entry.worktreeCleanup,
        providerInstances: {},
        ...(entry.mcpServers === undefined ? {} : { mcpServers: {} }),
        ...(entry.disabledSkills === undefined ? {} : { disabledSkills: {} }),
      }
    : null;
}

export const sweep = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const settings = yield* serverSettings.getSettings;
  const projects = yield* projectStore.list({ includeDeleted: true });
  const projectsById = new Map<string, ProjectStore.ProjectRow>(
    projects.map((project) => [project.projectId, project]),
  );

  const overrides = Object.entries(settings.projectSettingsOverrides).flatMap(
    ([projectId, entry]) => {
      const project = projectsById.get(projectId);
      if (project?.deletedAt === null) return [];
      const patch = project ? deletedProjectOverridePatch(entry) : null;
      if (NodeUtil.isDeepStrictEqual(entry, patch)) return [];
      return [[projectId, patch] as const];
    },
  );
  const approvals = settings.codexMcpToolApprovals.filter(
    ({ projectId }) => projectsById.get(projectId)?.deletedAt !== null,
  );
  if (overrides.length === 0 && approvals.length === 0) return;

  yield* serverSettings.updateSettings({
    projectSettingsOverrides: Object.fromEntries(overrides),
    revokeCodexMcpToolApprovals: approvals,
  });
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
