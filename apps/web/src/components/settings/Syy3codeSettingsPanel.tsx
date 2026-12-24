import { pickModelSelection } from "@t3tools/shared/model";

import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "~/providerInstances";
import { useInCatalogOrder } from "~/state/environmentOrder";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_AGENT_USAGE_REFRESH_MINUTES,
  MIN_AGENT_USAGE_REFRESH_MINUTES,
  type WindowCloseBehavior,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages } from "gt-react";

import { isElectron } from "~/env";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { WebhookNotificationSettings } from "./WebhookNotificationSettings";

const WINDOW_CLOSE_BEHAVIOR_LABELS: Record<WindowCloseBehavior, string> = {
  ask: msg("Ask", { $context: "window close behavior setting" }),
  close: msg("Always close", { $context: "window close behavior setting" }),
  minimize: msg("Always minimize", { $context: "window close behavior setting" }),
};

function isWindowCloseBehavior(value: unknown): value is WindowCloseBehavior {
  return value === "ask" || value === "close" || value === "minimize";
}

const NO_GROUPING = { useGrouping: false } as const;

function UsageRefreshSettings() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentUsageRefreshMinutes"]);
  const setting = useSearchableSetting();
  const gt = useGT();
  const minutes = settings.agentUsageRefreshMinutes;

  return (
    <SettingsSection id="usage-refresh" title={gt("Usage")}>
      <SettingsRow
        serverScoped
        settingKeys={["agentUsageRefreshMinutes"]}
        {...setting("agent-usage-refresh-minutes")}
        description={gt(
          "When an agent checks usage limits, read them again if the last read was at least this many minutes ago.",
        )}
        resetAction={
          mixed || minutes !== DEFAULT_UNIFIED_SETTINGS.agentUsageRefreshMinutes ? (
            <SettingResetButton
              ariaLabel={gt("Reset agent usage refresh interval to default")}
              onClick={() =>
                updateSettings({
                  agentUsageRefreshMinutes: DEFAULT_UNIFIED_SETTINGS.agentUsageRefreshMinutes,
                })
              }
            />
          ) : null
        }
        control={
          <div className="w-24">
            <NumberField
              value={mixed ? null : minutes}
              min={MIN_AGENT_USAGE_REFRESH_MINUTES}
              max={MAX_AGENT_USAGE_REFRESH_MINUTES}
              format={NO_GROUPING}
              size="sm"
              onValueCommitted={(value) => {
                if (value === null || !Number.isInteger(value) || (!mixed && value === minutes))
                  return;
                updateSettings({ agentUsageRefreshMinutes: value });
              }}
            >
              <NumberFieldGroup>
                <NumberFieldInput
                  aria-label={gt("Agent usage refresh interval in minutes")}
                  placeholder={mixed ? gt("Mixed") : undefined}
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["refreshUsagePeriodically"]}
        {...setting("refresh-usage-periodically")}
        description={gt(
          "Read usage limits again in the background while you use the app or an agent works. When off, they are read when you refresh or open Usage, when an agent checks them, and after a limit stops a turn.",
        )}
        resetAction={
          settings.refreshUsagePeriodically !==
          DEFAULT_UNIFIED_SETTINGS.refreshUsagePeriodically ? (
            <SettingResetButton
              ariaLabel={gt("Reset refresh usage periodically to default")}
              onClick={() =>
                updateSettings({
                  refreshUsagePeriodically: DEFAULT_UNIFIED_SETTINGS.refreshUsagePeriodically,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["refreshUsagePeriodically"]}
            checked={settings.refreshUsagePeriodically}
            onCheckedChange={(checked) =>
              updateSettings({ refreshUsagePeriodically: Boolean(checked) })
            }
            aria-label={gt("Refresh usage periodically")}
          />
        }
      />
    </SettingsSection>
  );
}

export function Syy3codeSettingsPanel({ desktop = isElectron }: { readonly desktop?: boolean }) {
  const windowCloseBehavior = useClientSettings((settings) => settings.windowCloseBehavior);
  const serverSettings = useScopedSettings();
  const updateServerSettings = useUpdateScopedSettings();
  const sideChatModel = useClientSettings((settings) => settings.sideChatDefaultModelSelection);
  const environments = useInCatalogOrder(useEnvironments().environments);
  const providersByEnvironment = useEnvironmentProviders();
  // The custom models below come from the scope's settings, so its providers must match them.
  const environmentId =
    useSettingsScope().target?.environmentId ??
    environments.find((candidate) => candidate.serverConfig)?.environmentId ??
    null;
  const providers =
    (environmentId && providersByEnvironment.get(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, serverSettings, null);
  const options = getCustomModelOptionsByInstance(serverSettings, providers);
  const firstEntry = entries.find(isProviderInstancePickerReady);
  const pickerInstanceId = sideChatModel?.instanceId ?? firstEntry?.instanceId;
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();

  return (
    <SettingsPageContainer>
      {desktop ? (
        <>
          <SettingsSection id="desktop" title={gt("Desktop")}>
            <SettingsRow
              {...setting("window-close-behavior")}
              devicePreference
              description={
                <T>
                  When work is running or a scheduled task is pending, choose what happens when you
                  close the main window.
                </T>
              }
              resetAction={
                windowCloseBehavior !== DEFAULT_CLIENT_SETTINGS.windowCloseBehavior ? (
                  <SettingResetButton
                    ariaLabel={gt("Reset window close behavior to default")}
                    onClick={() =>
                      void updateClientSettings({
                        windowCloseBehavior: DEFAULT_CLIENT_SETTINGS.windowCloseBehavior,
                      })
                    }
                  />
                ) : null
              }
              control={
                <Select
                  value={windowCloseBehavior}
                  onValueChange={(value) => {
                    if (isWindowCloseBehavior(value)) {
                      void updateClientSettings({ windowCloseBehavior: value });
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full sm:w-44"
                    aria-label={gt("When closing the window")}
                  >
                    <SelectValue>
                      {m(WINDOW_CLOSE_BEHAVIOR_LABELS[windowCloseBehavior])}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {Object.entries(WINDOW_CLOSE_BEHAVIOR_LABELS).map(([value, label]) => (
                      <SelectItem hideIndicator key={value} value={value}>
                        {m(label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          </SettingsSection>
          <SettingsSection id="side-chat" title={gt("Side chats")}>
            <SettingsRow
              {...setting("side-chat-default-model")}
              devicePreference
              description={gt(
                "Use this model when available. Otherwise, inherit the parent chat's model.",
              )}
              resetAction={
                sideChatModel ? (
                  <SettingResetButton
                    ariaLabel={gt("Reset side chat model")}
                    onClick={() =>
                      void updateClientSettings({ sideChatDefaultModelSelection: null })
                    }
                  />
                ) : null
              }
              control={
                pickerInstanceId ? (
                  <ProviderModelPicker
                    environmentId={environmentId}
                    activeInstanceId={pickerInstanceId}
                    model={sideChatModel?.model ?? ""}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={options}
                    {...(sideChatModel ? {} : { triggerLabel: gt("Inherit parent model") })}
                    onInstanceModelChange={(instanceId, model) =>
                      void updateClientSettings({
                        sideChatDefaultModelSelection: pickModelSelection(
                          sideChatModel,
                          instanceId,
                          model,
                        ),
                      })
                    }
                  />
                ) : (
                  gt("Inherit parent model")
                )
              }
            />
          </SettingsSection>
          <SettingsSection id="automations" title={gt("Automations")}>
            <SettingsRow
              serverScoped
              settingKeys={["deleteOneTimeTasksAfterSuccess"]}
              {...setting("delete-one-time-tasks-after-success")}
              description={gt(
                "Delete a one-time task once its run finishes successfully. A run that fails, is interrupted, or is postponed keeps the task so you can check the result.",
              )}
              resetAction={
                serverSettings.deleteOneTimeTasksAfterSuccess !==
                DEFAULT_UNIFIED_SETTINGS.deleteOneTimeTasksAfterSuccess ? (
                  <SettingResetButton
                    ariaLabel={gt("Reset delete one-time tasks after success to default")}
                    onClick={() =>
                      updateServerSettings({
                        deleteOneTimeTasksAfterSuccess:
                          DEFAULT_UNIFIED_SETTINGS.deleteOneTimeTasksAfterSuccess,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["deleteOneTimeTasksAfterSuccess"]}
                  checked={serverSettings.deleteOneTimeTasksAfterSuccess}
                  onCheckedChange={(checked) =>
                    updateServerSettings({ deleteOneTimeTasksAfterSuccess: Boolean(checked) })
                  }
                  aria-label={gt("Delete one-time tasks after success")}
                />
              }
            />
          </SettingsSection>
        </>
      ) : (
        <SettingsSection id="desktop" title={gt("Desktop")}>
          <div className="px-4 py-3 text-xs text-muted-foreground">
            <T>These settings are only available in the desktop app.</T>
          </div>
        </SettingsSection>
      )}
      <UsageRefreshSettings />
      <WebhookNotificationSettings />
    </SettingsPageContainer>
  );
}
