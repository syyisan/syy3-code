import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useRef, useState } from "react";

import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "../../lib/projectScriptKeybindings";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  releaseClaimedRoles,
} from "../../projectScripts";
import { useProjects } from "../../state/entities";
import { type LatestSettings, useProjectScriptChange } from "../../state/projectScriptChanges";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { NewProjectScriptInput } from "../projectScriptEditor";
import { m } from "../../i18n/messages";
import { toastManager } from "../ui/toast";

function reportScriptFailure(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: m(msg("Failed to save project actions")),
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("An error occurred.")),
    });
  }
  return mapAtomCommandResult(result, () => undefined);
}

interface ProjectScriptChange {
  readonly transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null;
  readonly scriptId?: string | undefined;
  readonly keybinding?: string | null | undefined;
  readonly onSettingsSaved?: (() => void) | undefined;
}

export function useProjectScriptSettings(
  targets: readonly {
    environmentId: EnvironmentId;
    keybindings: ResolvedKeybindingsConfig;
    project?: { id: ProjectId; scripts: readonly ProjectScript[] };
  }[],
) {
  const projects = useProjects();
  const changeScripts = useProjectScriptChange();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "project actions update");
  const upsertKeybinding = useAtomCommand(
    serverEnvironment.upsertKeybinding,
    "action shortcut update",
  );
  const removeKeybinding = useAtomCommand(
    serverEnvironment.removeKeybinding,
    "action shortcut removal",
  );

  /** `prepare` returns null when the action to change no longer exists. */
  async function change(
    prepare: (latest: LatestSettings) => ProjectScriptChange | null,
  ): Promise<AtomCommandResult<void, unknown>> {
    if (savingRef.current || targets.length === 0) {
      const message = m(msg("No available machine, or another action change is saving."));
      toastManager.add({
        type: "error",
        title: m(msg("Actions not saved")),
        description: message,
      });
      return AsyncResult.failure(Cause.fail(new Error(message)));
    }
    if (
      targets.some(
        ({ environmentId }) => !readEnvironmentScope(environmentId, AuthSettingsWriteScope),
      )
    ) {
      return reportScriptFailure(
        AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              requiredScope: AuthSettingsWriteScope,
              message: m(msg("This connection cannot change environment settings.")),
            }),
          ),
        ),
      );
    }
    savingRef.current = true;
    setSaving(true);
    const result = await changeScripts(
      targets.map(({ environmentId }) => environmentId),
      async (latest) => {
        const prepared = prepare(latest);
        return prepared
          ? writeTargets(latest, prepared)
          : AsyncResult.failure(Cause.fail(new Error(m(msg("Script not found.")))));
      },
    ).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
    return reportScriptFailure(result);
  }

  const persist = (
    transform: ProjectScriptChange["transform"],
    scriptId?: string,
    keybinding?: string | null,
  ) => change(() => ({ transform, scriptId, keybinding }));

  async function writeTargets(
    latest: LatestSettings,
    { transform, scriptId, keybinding, onSettingsSaved }: ProjectScriptChange,
  ): Promise<AtomCommandResult<void, unknown>> {
    const savedSettings = new Map<EnvironmentId, ServerSettings>();
    for (const { environmentId, keybindings, project } of targets) {
      let settings = savedSettings.get(environmentId) ?? latest(environmentId);
      const current = project
        ? resolveProjectScripts(settings, project)
        : settings.defaultProjectScripts;
      const nextScripts = transform(current);
      const effectiveScripts = nextScripts ?? settings.defaultProjectScripts;
      const result = await updateSettings({
        environmentId,
        input: {
          patch: project
            ? {
                projectSettingsOverrides: {
                  [project.id]:
                    nextScripts === null
                      ? clearProjectSettingsOverrides(settings, project.id, [
                          "defaultProjectScripts",
                        ])
                      : {
                          ...settings.projectSettingsOverrides[project.id],
                          defaultProjectScripts: nextScripts,
                        },
                },
              }
            : { defaultProjectScripts: nextScripts ?? [] },
        },
      });
      if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
      settings = result.value;
      savedSettings.set(environmentId, settings);
      onSettingsSaved?.();
      const changedIds = scriptId
        ? [scriptId]
        : current
            .filter((script) => !effectiveScripts.some((next) => next.id === script.id))
            .map((script) => script.id);
      for (const id of changedIds) {
        if (keybinding === undefined && effectiveScripts.some((script) => script.id === id)) {
          continue;
        }
        const command = commandForProjectScript(id);
        const previousValue = keybindingValueForCommand(keybindings, command);
        const previous = previousValue
          ? decodeProjectScriptKeybindingRule({ keybinding: previousValue, command })
          : null;
        const next = decodeProjectScriptKeybindingRule({ keybinding, command });
        const retainedElsewhere =
          !nextScripts?.some((script) => script.id === id) &&
          ((project && settings.defaultProjectScripts.some((script) => script.id === id)) ||
            Object.entries(settings.projectSettingsOverrides).some(
              ([projectId, entry]) =>
                projectId !== project?.id &&
                entry.defaultProjectScripts?.some((script) => script.id === id),
            ) ||
            projects.some(
              (other) =>
                other.environmentId === environmentId &&
                other.id !== project?.id &&
                resolveProjectScripts(settings, other).some((script) => script.id === id),
            ));
        const bindingResult = next
          ? await upsertKeybinding({
              environmentId,
              input: previous && previous.key !== next.key ? { ...next, replace: previous } : next,
            })
          : previous && !retainedElsewhere
            ? await removeKeybinding({ environmentId, input: previous })
            : null;
        if (bindingResult?._tag === "Failure") {
          return mapAtomCommandResult(bindingResult, () => undefined);
        }
      }
    }
    return AsyncResult.success(undefined);
  }

  function submit(
    scriptId: string | null,
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
    retryingCreation = false,
  ) {
    return change((latest) => {
      const existingIds = [
        ...projects.flatMap((project) => project.scripts.map((script) => script.id)),
        ...targets.flatMap(({ environmentId, project }) => {
          const settings = latest(environmentId);
          return [
            ...settings.defaultProjectScripts,
            ...Object.values(settings.projectSettingsOverrides).flatMap(
              (entry) => entry.defaultProjectScripts ?? [],
            ),
            ...(project?.scripts ?? []),
          ].map((script) => script.id);
        }),
      ];
      const id = scriptId ?? nextProjectScriptId(input.name, existingIds);
      const next = buildProjectScript(id, input);
      const creating = scriptId === null || retryingCreation;
      // Another window may have deleted the action since the editor opened.
      const missing =
        !creating &&
        targets.some(({ environmentId, project }) => {
          const settings = latest(environmentId);
          const current = project
            ? resolveProjectScripts(settings, project)
            : settings.defaultProjectScripts;
          return !current.some((script) => script.id === id);
        });
      if (missing) return null;
      return {
        transform: (current) => {
          const updated = current.map((script) =>
            script.id === id ? next : releaseClaimedRoles(script, input),
          );
          // A retried creation may have reached only some targets before failing.
          return creating && !current.some((script) => script.id === id)
            ? [...updated, next]
            : updated;
        },
        scriptId: id,
        keybinding: input.keybinding,
        onSettingsSaved: creating ? () => onActionCreated?.(id) : undefined,
      };
    });
  }

  return { saving, persist, submit };
}
