import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  requiredScopesForServerSettingsPatch,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts";

import { persistClientSettingsPatch, useMergedSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  readEnvironment,
  readEnvironmentProviders,
  useEnvironments,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  createScopedSettingsWriter,
  narrowSettingsScope,
  pendingScopedWritesAtom,
  planProjectOverridesClear,
  planProjectProviderInstanceOverride,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  settlePendingScopedWrites,
  type ProjectOverrideEntry,
  type ScopedSettingsPatch,
  type ScopedSettingsTarget,
  type SettingField,
} from "./scopedSettings";
import { targetsLackingModel } from "./useScopedModelAvailability";

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;
const writeScopedSettings = createScopedSettingsWriter(readSettings);

export function useScopedSettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const { target } = useSettingsScope();
  return useMergedSettings(target?.settings ?? DEFAULT_SERVER_SETTINGS, selector);
}

export function useScopedSettingsMixed(keys: readonly (keyof ServerSettings)[]): boolean {
  const { targets } = useSettingsScope();
  return scopedSettingsAreMixed(targets, keys);
}

export function useScopedSettingSource(keys: readonly (keyof ServerSettings)[]) {
  const { targets } = useSettingsScope();
  return scopedSettingsSource(targets, keys);
}

interface SkippedEnvironment {
  readonly label: string;
  readonly reason: string;
}

function useRunScopedPlan() {
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    environments: Parameters<typeof writeScopedSettings>[0],
    planner: Parameters<typeof writeScopedSettings>[1],
    onFailed?: () => void,
    /** Given for a bulk apply, which reports its result even when every save succeeds. */
    skipped?: readonly SkippedEnvironment[],
  ) => {
    const skippedLines = (skipped ?? []).map(({ label, reason }) =>
      m(msg("Skipped {label}: {reason}", { label, reason })),
    );
    const plan = planner(environments);
    if (plan.unavailableReason) {
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: plan.unavailableReason,
      });
      onFailed?.();
      return;
    }
    const save = {};
    const settle = (environmentId: EnvironmentId, saved?: ServerSettings) =>
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
        settlePendingScopedWrites(writes, { save, environmentId }, readEnvironment, saved),
      );
    appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
      ...writes,
      ...plan.serverWrites.map((write) => ({ ...write, save, plan: planner })),
    ]);
    void writeScopedSettings(
      environments,
      planner,
      async (request) => {
        appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
          writes.map((write) =>
            write.save === save && write.environmentId === request.environmentId
              ? { ...write, patch: request.input.patch, plan: undefined }
              : write,
          ),
        );
        const missing = requiredScopesForServerSettingsPatch(request.input.patch).find(
          (scope) => !readEnvironmentScope(request.environmentId, scope),
        );
        const result = missing
          ? AsyncResult.failure(
              Cause.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: missing,
                  message: m(msg("This connection lacks permission to change these settings.")),
                }),
              ),
            )
          : await persistServer(request).catch((error: unknown) => {
              settle(request.environmentId);
              throw error;
            });
        settle(request.environmentId, result._tag === "Success" ? result.value : undefined);
        return result;
      },
      persistClientSettingsPatch,
    ).then(({ failedEnvironments, savedEnvironments, savedEnvironmentCount }) => {
      const savedLine = () =>
        m(
          msg("Saved on {environments}.", {
            environments: savedEnvironments.map(({ label }) => label).join(", "),
          }),
        );
      if (failedEnvironments.length === 0) {
        if (skipped === undefined) return;
        toastManager.add({
          type: "success",
          title: m(msg("Setting applied")),
          description: [savedLine(), ...skippedLines].join("\n"),
        });
        return;
      }
      onFailed?.();
      toastManager.add({
        type: "error",
        title:
          savedEnvironmentCount > 0
            ? m(msg("Setting saved on some environments"))
            : m(msg("Setting not saved")),
        description: [
          ...failedEnvironments.map(({ label, message }) =>
            m(msg("Could not save on {label}: {message}", { label, message })),
          ),
          ...(savedEnvironmentCount > 0 ? [savedLine()] : []),
          ...skippedLines,
        ].join("\n"),
      });
    });
  };
}

export function useUpdateScopedSettings() {
  const { scope, environments, deviceOnly, targets, target } = useSettingsScope();
  const run = useRunScopedPlan();
  /** `onFailed` runs when any target rejects or drops the patch, so a draft can fall back. */
  return (patch: ScopedSettingsPatch, options?: { readonly onFailed?: () => void }) => {
    const lacking =
      target && targets.length > 1
        ? targetsLackingModel(targets, target, patch, readEnvironmentProviders)
        : [];
    if (lacking.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(
          msg("Model unavailable on {environments}. Kept the existing selection there.", {
            environments: [...new Set(lacking.map(({ label }) => label))].join(", "),
          }),
        ),
      });
      if (lacking.length === targets.length) {
        options?.onFailed?.();
        return;
      }
    }
    const receivingScope =
      lacking.length === 0
        ? scope
        : narrowSettingsScope(
            scope,
            targets.filter((candidate) => !lacking.includes(candidate)),
          );
    run(
      environments,
      (current) => planScopedSettingsPatch(receivingScope, current, patch, { deviceOnly }),
      options?.onFailed,
    );
  };
}

/** Writes one value to just `writes`, then reports where it was saved, failed and was skipped. */
export function useApplyScopedSettings() {
  const { scope, environments } = useSettingsScope();
  const run = useRunScopedPlan();
  return (
    writes: readonly ScopedSettingsTarget[],
    patch: ServerSettingsPatch,
    skipped: readonly SkippedEnvironment[],
  ) => {
    const receivingScope = narrowSettingsScope(scope, writes);
    run(
      environments,
      (current) => planScopedSettingsPatch(receivingScope, current, patch),
      undefined,
      skipped,
    );
  };
}

export function useClearScopedSettings() {
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (keys: readonly ProjectScopedServerSettingKey[], field?: SettingField) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planScopedSettingsClear(context.scope, current, keys, field),
    );
  };
}

export function useClearProjectOverrides() {
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (
    entries: readonly ProjectOverrideEntry[],
    keys: readonly ProjectScopedServerSettingKey[],
    field?: SettingField,
  ) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planProjectOverridesClear(current, entries, keys, field),
    );
  };
}

export function useUpdateProjectProviderOverride(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const run = useRunScopedPlan();
  return (
    projectIds: readonly ProjectId[],
    instanceId: ProviderInstanceId,
    value: boolean | undefined,
  ) => {
    if (projectIds.length === 0) return;
    run(environments, (current) =>
      planProjectProviderInstanceOverride(current, environmentId, projectIds, instanceId, value),
    );
  };
}

export function useScopedSettingsWriteAllowed() {
  const { connectedEnvironments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  return (
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((target) => writable.has(target.environmentId))
  );
}
