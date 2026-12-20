import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  McpServerConfig,
  McpServerName,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const decodeName = Schema.decodeUnknownOption(McpServerName);
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(McpServerConfig));

export function McpServerSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [draft, setDraft] = useState<{ name: string; json: string; original?: string } | null>(
    null,
  );
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  if (settings === null) return null;
  const servers = settings.mcpServers;
  const canEdit = canManageProviders && canWriteSettings && !saving;

  function edit(name: string, config: McpServerConfig) {
    const json = JSON.stringify(config, null, 2);
    setDraft({ name, json, ...(name === "" ? {} : { original: json }) });
    setInvalid(false);
  }

  function write(name: string, config: McpServerConfig | null) {
    setSaving(true);
    return updateSettings({
      environmentId,
      input: { patch: { mcpServers: { [name]: config } } },
    })
      .then((result) => {
        if (result._tag === "Success") setDraft(null);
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
      draft.original !== JSON.stringify(servers[name.value], null, 2)
    ) {
      setInvalid(true);
      return;
    }
    void write(name.value, config.value);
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
      {Object.entries(servers).map(([name, config]) => (
        <SettingsRow key={name} title={name} description={config.enabled ? gt("On") : gt("Off")}>
          <Button
            size="sm"
            variant="outline"
            disabled={!canEdit}
            onClick={() => edit(name, config)}
          >
            <T>Edit</T>
          </Button>
        </SettingsRow>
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
          {invalid ? (
            <p role="alert">
              <T>Check the server name and JSON configuration.</T>
            </p>
          ) : null}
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
                    setInvalid(true);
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
