import { useAtomValue } from "@effect/atom-react";
import { pickModelSelection } from "@t3tools/shared/model";

import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "~/providerInstances";
import { useInCatalogOrder } from "~/state/environmentOrder";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { resolveModelPickerSelectedModel } from "../chat/ModelPickerContent";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_AGENT_USAGE_REFRESH_MINUTES,
  MIN_AGENT_USAGE_REFRESH_MINUTES,
  type WindowCloseBehavior,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages } from "gt-react";

import { APP_BASE_NAME } from "~/branding";
import { isElectron } from "~/env";
import { updateClientSettings, useClientSettings, useMergedSettings } from "~/hooks/useSettings";
import { isMacPlatform } from "~/lib/utils";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { isConnectedWithConfig } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useNotificationMode } from "./useNotificationMode";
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
  tray: msg("Keep in tray", { $context: "window close behavior setting" }),
};

function isWindowCloseBehavior(value: unknown): value is WindowCloseBehavior {
  return typeof value === "string" && Object.hasOwn(WINDOW_CLOSE_BEHAVIOR_LABELS, value);
}

function WindowCloseBehaviorRow() {
  const behavior = useClientSettings((settings) => settings.windowCloseBehavior);
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  // macOS keeps the app running without a window, so it has no tray icon.
  const offered = Object.keys(WINDOW_CLOSE_BEHAVIOR_LABELS)
    .filter(isWindowCloseBehavior)
    .filter((value) => value !== "tray" || !isMacPlatform(navigator.platform));

  return (
    <SettingsRow
      {...setting("window-close-behavior")}
      devicePreference
      description={
        behavior === "tray" ? (
          gt(
            "Closing the main window always keeps {appName} running in the system tray, so agents and remote connections keep working. Open or quit it from the tray icon. If your desktop has no system tray, the window is minimized instead.",
            { appName: APP_BASE_NAME },
          )
        ) : (
          <T>
            When work is running or a scheduled task is pending, choose what happens when you close
            the main window.
          </T>
        )
      }
      status={permissionMessage}
      resetAction={
        behavior !== DEFAULT_CLIENT_SETTINGS.windowCloseBehavior ? (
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
        <>
          {behavior === "tray" && !hasDesktopNotifications(mode) ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={requesting}
              onClick={() =>
                void setMode(
                  hasNotificationSound(mode) ? "notifications-and-sound" : "notifications",
                )
              }
            >
              <T>Turn on notifications</T>
            </Button>
          ) : null}
          <Select
            value={behavior}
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
              <SelectValue>{m(WINDOW_CLOSE_BEHAVIOR_LABELS[behavior])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {offered.map((value) => (
                <SelectItem hideIndicator key={value} value={value}>
                  {m(WINDOW_CLOSE_BEHAVIOR_LABELS[value])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </>
      }
    />
  );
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
  const serverSettings = useScopedSettings();
  const updateServerSettings = useUpdateScopedSettings();
  const sideChatModel = useClientSettings((settings) => settings.sideChatDefaultModelSelection);
  const environments = useInCatalogOrder(useEnvironments().environments);
  const providersByEnvironment = useEnvironmentProviders();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const { target } = useSettingsScope();
  const connected = environments.filter(isConnectedWithConfig);
  // This device's choice stays editable while the scope is offline, so another environment, in the
  // order the scope itself prefers them, stands in.
  const standIn =
    connected.find((candidate) => candidate.environmentId === localEnvironmentId) ??
    connected[0] ??
    environments.find((candidate) => candidate.serverConfig);
  const environmentId = target?.environmentId ?? standIn?.environmentId ?? null;
  const environmentLabel = target?.label ?? standIn?.label;
  // Custom models come from settings, so they must be the same environment's as its providers.
  const modelSettings = useMergedSettings(
    target?.settings ?? standIn?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const providers =
    (environmentId && providersByEnvironment.get(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, modelSettings, null);
  const options = getCustomModelOptionsByInstance(modelSettings, providers);
  const firstEntry = entries.find(isProviderInstancePickerReady);
  const pickerInstanceId = sideChatModel?.instanceId ?? firstEntry?.instanceId;
  const setting = useSearchableSetting();
  const gt = useGT();
  const activeEntry = entries.find((entry) => entry.instanceId === pickerInstanceId);
  // The picker shows its first model for one it does not list, but a side chat here would inherit.
  const sideChatModelMissing =
    sideChatModel !== null &&
    entries.length > 0 &&
    (!activeEntry?.enabled ||
      !activeEntry.isAvailable ||
      !resolveModelPickerSelectedModel({
        driverKind: activeEntry.driverKind,
        model: sideChatModel.model,
        options: options.get(sideChatModel.instanceId) ?? [],
      }));
  const sideChatTriggerLabel = !sideChatModel
    ? gt("Inherit parent model")
    : sideChatModelMissing
      ? gt("{model} (Unavailable)", { model: sideChatModel.model })
      : undefined;

  return (
    <SettingsPageContainer>
      {desktop ? (
        <>
          <SettingsSection id="desktop" title={gt("Desktop")}>
            <WindowCloseBehaviorRow />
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
      <SettingsSection id="side-chat" title={gt("Side chats")}>
        <SettingsRow
          {...setting("side-chat-default-model")}
          devicePreference
          description={gt(
            "Use this model when available. Otherwise, inherit the parent chat's model.",
          )}
          status={
            // Each environment lists its own models, and the choice applies on all of them.
            pickerInstanceId && environments.length > 1 && environmentLabel
              ? gt("Showing models from {environment}.", { environment: environmentLabel })
              : undefined
          }
          resetAction={
            sideChatModel ? (
              <SettingResetButton
                ariaLabel={gt("Reset side chat model")}
                onClick={() => void updateClientSettings({ sideChatDefaultModelSelection: null })}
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
                {...(sideChatTriggerLabel === undefined
                  ? {}
                  : { triggerLabel: sideChatTriggerLabel })}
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
      <UsageRefreshSettings />
      <WebhookNotificationSettings />
    </SettingsPageContainer>
  );
}
