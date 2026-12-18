import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  WebhookNotificationError,
} from "@t3tools/contracts";
import {
  WebhookNotificationPreset,
  type WebhookNotificationSwitch,
  webhookNotificationPresetOf,
  webhookNotificationPresetSwitches,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const isWebhookNotificationError = Schema.is(WebhookNotificationError);

const PRESET_LABELS = {
  all: msg("Everything", { $context: "webhook notification preset" }),
  important: msg("Important only", { $context: "webhook notification preset" }),
  none: msg("Nothing", { $context: "webhook notification preset" }),
  custom: msg("Custom", { $context: "webhook notification preset" }),
};

const EVENT_ROWS: ReadonlyArray<{
  readonly id: SettingsSearchItemId;
  readonly key: WebhookNotificationSwitch;
  readonly description: string;
}> = [
  {
    id: "notify-on-approval",
    key: "notifyOnApproval",
    description: msg("An agent is waiting for you to approve an action."),
  },
  {
    id: "notify-on-input",
    key: "notifyOnInput",
    description: msg("An agent asked you a question."),
  },
  {
    id: "notify-on-failure",
    key: "notifyOnFailure",
    description: msg("A turn stopped with an error."),
  },
  {
    id: "notify-on-agent",
    key: "notifyOnAgent",
    description: msg("An agent sends a notice you asked for, such as when a long task is done."),
  },
  {
    id: "notify-on-completion",
    key: "notifyOnCompletion",
    description: msg("A thread finished its turn."),
  },
];

function isHttpsUrl(value: string) {
  return URL.canParse(value) && new URL(value).protocol === "https:";
}

function isPreset(value: unknown): value is WebhookNotificationPreset {
  return WebhookNotificationPreset.literals.some((preset) => preset === value);
}

export function WebhookNotificationSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings().webhookNotifications;
  const updateSettings = useUpdateScopedSettings();
  const single = connectedEnvironments.length === 1 ? connectedEnvironments[0]! : null;
  const canChooseWebhook = useEnvironmentScope(single?.environmentId ?? null, AuthAccessWriteScope);
  const [urlError, setUrlError] = useState<string | null>(null);

  if (connectedEnvironments.length === 0) return null;
  const unsupported = connectedEnvironments.filter(
    (environment) =>
      environment.serverConfig?.environment.capabilities.webhookNotifications !== true,
  );
  if (unsupported.length > 0) {
    return (
      <SettingsSection id="notifications" title={gt("Notifications")}>
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {gt("Update {environments} to use webhook notifications.", {
            environments: unsupported.map((environment) => environment.label).join(", "),
          })}
        </p>
      </SettingsSection>
    );
  }

  const configured = settings.url !== "";
  const preset = webhookNotificationPresetOf(settings);
  const saveUrl = (url: string) => {
    if (url !== "" && !isHttpsUrl(url)) {
      setUrlError(gt("Enter a public https:// address."));
      return;
    }
    setUrlError(null);
    updateSettings({ webhookNotifications: { url } });
  };

  const urlDescription =
    single === null
      ? gt("Select one environment to set its webhook. Each environment sends on its own.")
      : !canChooseWebhook
        ? gt("Only a connection that can manage access to this environment can change it.")
        : gt(
            "This environment posts its notifications here as JSON, ready for IFTTT and similar services. Use a public https:// address.",
          );

  return (
    <SettingsSection id="notifications" title={gt("Notifications")}>
      <SettingsRow
        serverScoped
        settingKeys={["webhookNotifications"]}
        {...setting("notification-webhook")}
        description={
          <>
            {urlDescription}
            {urlError ? <span className="block text-destructive">{urlError}</span> : null}
          </>
        }
        control={
          single === null ? null : (
            <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-72">
              <SecretInput
                size="sm"
                className="min-w-0 flex-1"
                aria-label={gt("Webhook URL")}
                placeholder="https://"
                configured={configured}
                disabled={!canChooseWebhook}
                value=""
                onCommit={(next) => saveUrl(next.trim())}
              />
              {configured && canChooseWebhook ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-destructive"
                  aria-label={gt("Remove webhook URL")}
                  onClick={() => saveUrl("")}
                >
                  <XIcon className="size-3.5" />
                </Button>
              ) : null}
              <SendTestButton environmentId={single.environmentId} configured={configured} />
            </div>
          )
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["webhookNotifications"]}
        {...setting("notification-preset")}
        description={gt("Pick a starting point, then adjust each event below.")}
        control={
          <Select
            value={preset ?? "custom"}
            onValueChange={(value) => {
              if (isPreset(value)) {
                updateSettings({ webhookNotifications: webhookNotificationPresetSwitches(value) });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt("Notify me about")}>
              <SelectValue>{m(PRESET_LABELS[preset ?? "custom"])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WebhookNotificationPreset.literals.map((value) => (
                <SelectItem hideIndicator key={value} value={value}>
                  {m(PRESET_LABELS[value])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {EVENT_ROWS.map((row) => {
        const searchable = setting(row.id);
        return (
          <SettingsRow
            key={row.key}
            serverScoped
            settingKeys={["webhookNotifications"]}
            {...searchable}
            description={m(row.description)}
            control={
              <Switch
                checked={settings[row.key]}
                onCheckedChange={(checked) =>
                  updateSettings({ webhookNotifications: { [row.key]: Boolean(checked) } })
                }
                aria-label={searchable.title}
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}

function SendTestButton({
  environmentId,
  configured,
}: {
  readonly environmentId: EnvironmentId;
  readonly configured: boolean;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    serverEnvironment.sendTestNotification.permissionAtom(environmentId),
  );
  const sendTest = useAtomCommand(serverEnvironment.sendTestNotification);
  const [testing, setTesting] = useState(false);
  const run = async () => {
    if (testing) return;
    setTesting(true);
    const result = await sendTest({ environmentId, input: {} }).finally(() => setTesting(false));
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt("Test notification sent") });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt("Test notification failed"),
      description: isWebhookNotificationError(failure)
        ? failureText(gt, failure)
        : gt("The server couldn't send it. Try again."),
    });
  };
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={!configured || !allowed || testing}
      onClick={() => void run()}
    >
      <T>Send test</T>
    </Button>
  );
}

function failureText(gt: ReturnType<typeof useGT>, failure: WebhookNotificationError) {
  switch (failure.reason) {
    case "not-configured":
      return gt("Add a webhook URL first.");
    case "invalid-url":
      return gt("The webhook URL must start with https://.");
    case "private-address":
      return gt("The webhook URL points to a private or local address. Use a public one.");
    case "unreadable-url":
      return gt("The saved webhook URL couldn't be read. Enter it again.");
    case "unreachable":
      return gt("Couldn't reach the webhook.");
    case "rejected":
      return failure.status === undefined
        ? gt("The webhook answered with an error.")
        : gt("The webhook answered with HTTP {status}.", { status: failure.status });
  }
}
