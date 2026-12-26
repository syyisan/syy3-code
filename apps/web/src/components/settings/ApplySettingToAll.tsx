import { AuthSettingsWriteScope, type ServerSettings } from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";

import { APP_BASE_NAME } from "~/branding";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { PopoverClose } from "../ui/popover";
import {
  applySettingPatch,
  type ApplySkipReason,
  planApplySettingToAll,
} from "./ApplySettingToAll.logic";
import type { ScopedSettingsTarget, SettingField } from "./scopedSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";
import { targetsLackingModel } from "./useScopedModelAvailability";
import { useApplyScopedSettings } from "./useScopedSettings";

const SKIP_REASONS: Record<ApplySkipReason, string> = {
  offline: msg("Not connected"),
  permission: msg("No permission to change its settings"),
  managed: msg("Managed by an administrator"),
  model: msg("Model not available there"),
  version: msg("Needs a newer version of {appName}", { appName: APP_BASE_NAME }),
};

/** Shows what one value would change on the other selected environments, then writes it there. */
export function ApplySettingToAll({
  source,
  keys,
  field,
  managedPaths,
  labelFor,
  describe,
}: {
  source: ScopedSettingsTarget;
  keys: readonly (keyof ServerSettings)[];
  field: SettingField | undefined;
  managedPaths: readonly string[] | undefined;
  labelFor: (target: ScopedSettingsTarget) => string;
  describe: (settings: ServerSettings) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments, targets } = useSettingsScope();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const providers = useEnvironmentProvidersIgnoringCheckedAt();
  const apply = useApplyScopedSettings();
  const patch = applySettingPatch(source, keys, field);
  const { differs, writes, ...plan } = planApplySettingToAll({
    source,
    environments,
    targets,
    keys,
    field,
    managedPaths,
    canWrite: (environmentId) => writable.has(environmentId),
    lacking: targetsLackingModel(targets, source, patch, (id) => providers.get(id)),
  });
  if (!differs) return null;
  const skipped = plan.skipped.map((skip) => {
    const environment = environments.find((entry) => entry.environmentId === skip.environmentId);
    return environment
      ? { ...skip, label: settingsScopeEnvironmentLabel(environment, environments) }
      : skip;
  });
  const value = describe(source.settings);
  return (
    <Collapsible className="mx-2 mt-1.5">
      <CollapsibleTrigger render={<Button size="xs" variant="outline" />}>
        <T>Apply to all</T>
        <ChevronRightIcon aria-hidden className="[[data-panel-open]_&]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="space-y-2.5 pt-2.5 text-xs text-muted-foreground">
          <div>
            <h5 className="font-medium text-foreground">
              <T>New value</T>
            </h5>
            <p className="max-h-32 overflow-y-auto wrap-anywhere whitespace-pre-wrap ps-2.5">
              <bdi>{value}</bdi>
            </p>
          </div>
          {writes.length > 0 ? (
            <div>
              <h5 className="font-medium text-foreground">
                <T>Will change</T>
              </h5>
              <ul role="list" className="space-y-1 ps-2.5">
                {writes.map((target) => (
                  <li key={`${target.environmentId}:${target.projectId ?? ""}`}>
                    <div className="wrap-anywhere text-foreground">
                      <bdi>{labelFor(target)}</bdi>
                    </div>
                    <div className="line-clamp-3 wrap-anywhere">
                      {gt("Now: {value}", { value: describe(target.settings) })}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {skipped.length > 0 ? (
            <div>
              <h5 className="font-medium text-foreground">
                <T>Will be skipped</T>
              </h5>
              <ul role="list" className="space-y-1 ps-2.5">
                {skipped.map(({ environmentId, label, reason }, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- one environment can list two checkouts
                  <li key={`${environmentId}:${index}`}>
                    <div className="wrap-anywhere text-foreground">
                      <bdi>{label}</bdi>
                    </div>
                    <div>{m(SKIP_REASONS[reason])}</div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {writes.length > 0 ? (
            <PopoverClose
              render={<Button size="xs" />}
              onClick={() =>
                apply(
                  writes,
                  patch,
                  skipped.map(({ label, reason }) => ({ label, reason: m(SKIP_REASONS[reason]) })),
                )
              }
            >
              <T context="button that writes the setting">Apply</T>
            </PopoverClose>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
