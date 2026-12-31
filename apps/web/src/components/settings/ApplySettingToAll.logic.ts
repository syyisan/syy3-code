import {
  globalIdleCompaction,
  isManagedSettingPath,
  type ManagedPolicySummary,
  readsIdleCompactionModes,
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

import {
  pickSettingField,
  settingValueForLayer,
  type ScopedSettingsTarget,
  type SettingField,
} from "./scopedSettings";

/**
 * An allow-list, so a new setting is not offered until someone decides it means the same on every
 * machine. Left out: paths, commands, secrets, what a machine's hardware or power allows, who can
 * reach it, disk cleanup, and values the preview cannot spell out.
 */
const APPLICABLE_SETTINGS: ReadonlySet<keyof ServerSettings> = new Set<keyof ServerSettings>([
  "agentUsageRefreshMinutes",
  "autoResumeLimitedThreads",
  "backgroundCompactionEnabled",
  "branchNameInstructions",
  "branchNamePrefix",
  "branchNamingMode",
  "compactIdleThreads",
  "contentTranslationEnabled",
  "contentTranslationLanguage",
  "contentTranslationModelSelection",
  "continueThreadsAfterServerUpdate",
  "defaultAutoPull",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "deleteOneTimeTasksAfterSuccess",
  "enableAgentBrowserAccess",
  "enableProviderUpdateChecks",
  "fallbackModelSelection",
  "ghqCloneLayout",
  "idleCompaction",
  "newWorktreesStartFromOrigin",
  "promptSuggestionsEnabled",
  "pullRequestMergeMethod",
  "refreshUsagePeriodically",
  "removeAgentCreditsOnMerge",
  "responseStreamingMode",
  "reviewGuideInstructions",
  "reviewGuideModelSelection",
  "reviewGuidesEnabled",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "snoozeLimitedThreads",
  "sourceControlWriterModelSelection",
  "sourceControlWritingStyle",
  "speechPostProcessingModelSelection",
  "speechProjectCustomWords",
  "textGenerationFallback",
  "textGenerationModelSelection",
  "threadGroupsEnabled",
  "threadTitleInstructions",
  "workflowSkippedRunsKept",
  "workflowsEnabled",
  "worktreeSubmodules",
]);

export const canApplySettingToAll = (keys: readonly (keyof ServerSettings)[]) =>
  keys.length > 0 && keys.every((key) => APPLICABLE_SETTINGS.has(key));

export type ApplySkipReason = "offline" | "permission" | "managed" | "model" | "version";

export interface ApplySkip {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: ApplySkipReason;
}

interface ApplyEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: { readonly managedPolicy?: ManagedPolicySummary | undefined } | null;
}

export function applySettingPatch(
  source: Pick<ScopedSettingsTarget, "settings">,
  keys: readonly (keyof ServerSettings)[],
  field: SettingField | undefined,
): ServerSettingsPatch {
  const names = typeof field === "string" ? [field] : field;
  return Object.fromEntries(
    keys.map((key) => [key, pickSettingField(settingValueForLayer(source.settings, key), names)]),
  );
}

/** Who gets the source's value, and who is left alone and why. Targets that already agree are in neither. */
export function planApplySettingToAll({
  source,
  environments,
  targets,
  keys,
  field,
  managedPaths = [],
  canWrite,
  lacking,
}: {
  source: ScopedSettingsTarget;
  /** Every selected environment, connected or not. */
  environments: readonly ApplyEnvironment[];
  /** The connected ones, or their checkouts. */
  targets: readonly ScopedSettingsTarget[];
  keys: readonly (keyof ServerSettings)[];
  field?: SettingField | undefined;
  managedPaths?: readonly string[] | undefined;
  canWrite: (environmentId: EnvironmentId) => boolean;
  lacking: readonly ScopedSettingsTarget[];
}) {
  const valueOf = (target: ScopedSettingsTarget) =>
    keys.map((key) => pickSettingField(settingValueForLayer(target.settings, key), field));
  const wanted = valueOf(source);
  const paths = [...keys, ...managedPaths];
  const reasonFor = (target: ScopedSettingsTarget): ApplySkipReason | null => {
    const policy = environments.find((entry) => entry.environmentId === target.environmentId)
      ?.serverConfig?.managedPolicy;
    if (paths.some((path) => isManagedSettingPath(policy, path))) return "managed";
    if (!canWrite(target.environmentId)) return "permission";
    if (lacking.includes(target)) return "model";
    if (
      keys.includes("idleCompaction") &&
      globalIdleCompaction(source.settings) === "off" &&
      !readsIdleCompactionModes(target.settings)
    ) {
      return "version";
    }
    return null;
  };
  const writes: ScopedSettingsTarget[] = [];
  const skipped: ApplySkip[] = [];
  for (const target of targets) {
    if (Equal.equals(valueOf(target), wanted)) continue;
    const reason = reasonFor(target);
    if (reason === null) writes.push(target);
    else skipped.push({ environmentId: target.environmentId, label: target.label, reason });
  }
  const differs = writes.length + skipped.length > 0;
  const reached = new Set(targets.map((target) => target.environmentId));
  for (const { environmentId, label } of environments) {
    if (!reached.has(environmentId)) {
      skipped.push({ environmentId, label, reason: "offline" });
    }
  }
  return { differs, writes, skipped };
}
