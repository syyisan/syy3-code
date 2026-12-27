import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  McpServerConfig,
  McpServerName,
  type EnvironmentId,
  type McpServerConfigWrite,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { APP_BASE_NAME } from "~/branding";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { addsOAuthClient, mcpServerWrite, variablesNeedingValue } from "./McpServerSettings.logic";
import { persistScopedSettingsPatch } from "./scopedSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const decodeName = Schema.decodeUnknownOption(McpServerName);
// A key the schema doesn't know would be dropped with its value, such as `env` on an HTTP server.
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(McpServerConfig), {
  onExcessProperty: "error",
});

export function McpServerSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentTools === true,
  );
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<{ name: string; json: string; original?: string } | null>(
    null,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (settings === null) return null;
  const current = settings;
  const servers = settings.mcpServers;
  const invalidMessage = gt("Check the server name and JSON configuration.");
  const canEdit = supported && canManageProviders && canWriteSettings && !saving;

  function edit(name: string, config: McpServerConfig) {
    const json = JSON.stringify(config, null, 2);
    setDraft({ name, json, ...(name === "" ? {} : { original: json }) });
    setProblem(null);
  }

  function write(name: string, config: McpServerConfigWrite | null) {
    setSaving(true);
    setProblem(null);
    return persistScopedSettingsPatch(
      {
        clientPatch: {},
        hasClientWrite: false,
        serverWrites: [
          {
            environmentId,
            label: environmentId,
            previous: current,
            patch: { mcpServers: { [name]: config } },
          },
        ],
        unavailableReason: null,
      },
      updateSettings,
      () => {},
    )
      .then(({ failedEnvironments: [failed] }) => {
        if (failed === undefined) setDraft(null);
        else setProblem(failed.message);
      })
      .finally(() => setSaving(false));
  }

  function save() {
    if (draft === null || !canEdit) return;
    const name = decodeName(draft.name);
    const config = decodeConfig(draft.json);
    if (
      name._tag === "None" ||
      config._tag === "None" ||
      addsOAuthClient(servers[name.value], config.value) ||
      draft.original !== JSON.stringify(servers[name.value], null, 2)
    ) {
      setProblem(invalidMessage);
      return;
    }
    const missing = variablesNeedingValue(servers[name.value], config.value);
    if (missing.length > 0) {
      setProblem(
        gt(
          "Enter the value again for {names}. A saved secret is kept only under the same name, with sensitive and valueRedacted left as they are.",
          { names: missing.join(", ") },
        ),
      );
      return;
    }
    void write(name.value, mcpServerWrite(servers[name.value], config.value));
  }

  return (
    <SettingsSection
      id="mcp-servers"
      title={gt("MCP servers")}
      headerAction={
        <Button
          size="sm"
          variant="outline"
          disabled={!canEdit}
          onClick={() =>
            edit("", {
              enabled: true,
              transport: { type: "stdio", command: "", args: [], env: [] },
            })
          }
        >
          <T>Add server</T>
        </Button>
      }
    >
      <p className="p-3 text-xs text-muted-foreground">
        {supported
          ? gt("Changes apply from an agent's next message, once its background work is done.")
          : gt("This environment does not support this setting. Update {appName} on it.", {
              appName: APP_BASE_NAME,
            })}
      </p>
      {Object.entries(servers).map(([name, config]) => (
        <SettingsRow
          key={name}
          title={name}
          description={config.enabled ? gt("On") : gt("Off")}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit}
              onClick={() => edit(name, config)}
            >
              <T>Edit</T>
            </Button>
          }
        />
      ))}
      {draft && canManageProviders && canWriteSettings ? (
        <form
          className="grid gap-3 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <label className="grid gap-1">
            <T>Server name</T>
            <Input
              value={draft.name}
              disabled={draft.original !== undefined || saving}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <label className="grid gap-1">
            <T>Server configuration (JSON)</T>
            <Textarea
              data-broadcast-field
              value={draft.json}
              disabled={saving}
              rows={10}
              onChange={(event) => setDraft({ ...draft, json: event.target.value })}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            <T>
              Use <code>sensitive: true</code> for secrets. Leave a saved secret blank to keep its
              value.
            </T>
          </p>
          {problem === null ? null : <p role="alert">{problem}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {draft.original === undefined ? null : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canEdit}
                onClick={() => {
                  if (draft.original === JSON.stringify(servers[draft.name], null, 2)) {
                    void write(draft.name, null);
                  } else {
                    setProblem(invalidMessage);
                  }
                }}
              >
                <T>Remove server</T>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => setDraft(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={!canEdit}>
              <T>Save</T>
            </Button>
          </div>
        </form>
      ) : null}
    </SettingsSection>
  );
}
