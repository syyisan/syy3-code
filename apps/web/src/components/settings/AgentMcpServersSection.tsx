import { useAtomValue } from "@effect/atom-react";
import {
  ALL_AGENTS,
  agentMcpServerList,
  agentMcpServerSwitch,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  isAgentMcpServerAdded,
} from "@t3tools/client-runtime/tools-settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import {
  DEFAULT_SERVER_SETTINGS,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EnvironmentId,
  type UnreadAgentMcpFile,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { APP_BASE_NAME } from "~/branding";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useMcpServerAccess } from "./useMcpServerAccess";
import { useMcpServerSave } from "./useMcpServerSave";

/** The MCP servers in the agents' own configs, each to copy into the environment's. */
export function AgentMcpServersSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerImport === true,
  );
  const { canManageProviders, disabledReason, agentSwitch } = useMcpServerAccess(environmentId);
  // The environment refuses the list without the permission, and the section above says so.
  if (!supported || !canManageProviders) return null;
  return (
    <AgentMcpServers
      environmentId={environmentId}
      disabledReason={disabledReason}
      agentSwitch={agentSwitch}
    />
  );
}

function AgentMcpServers({
  environmentId,
  disabledReason,
  agentSwitch,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabledReason: string | undefined;
  readonly agentSwitch: ReturnType<typeof useMcpServerAccess>["agentSwitch"];
}) {
  const gt = useGT();
  const save = useMcpServerSave(environmentId);
  const [switching, setSwitching] = useState<ReadonlyMap<string, boolean>>(new Map());
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
  const listRef = useRef<HTMLUListElement>(null);
  const dialog = useMcpServerDialog({ environmentId, disabledReason, savedFocus: listRef });
  const title = gt("Found in your agents");
  const section = (children: ReactNode, filter?: ReactNode) => (
    <SettingsSection
      id="agent-mcp-servers"
      title={title}
      description={
        <>
          {gt(
            "Servers from your agents' own configs. Adding one copies it to {appName} without changing their files.",
            { appName: APP_BASE_NAME },
          )}
          {agentSwitch.supported ? (
            <>
              {" "}
              {gt(
                "A switch turns a server off only in {appName}, for Claude and Codex. Other agents always start their own servers.",
                { appName: APP_BASE_NAME },
              )}
            </>
          ) : null}
        </>
      }
      headerAction={filter}
    >
      {children}
      {dialog.dialog}
    </SettingsSection>
  );
  if (query.data === null) {
    return section(
      query.error === null ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Reading your agents' configs…</T>
            </span>
          }
          role="status"
        />
      ) : (
        <SettingsRow
          title={<T>Couldn't read your agents' configs</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={query.refresh}>
              <T>Try again</T>
            </Button>
          }
        />
      ),
    );
  }
  const current = settings ?? DEFAULT_SERVER_SETTINGS;
  const configs = current.mcpServers;
  const { agents, shown, servers, unlisted } = agentMcpServerList(
    query.data.servers,
    current,
    agentFilter,
  );
  const setOn = async (name: string, on: boolean) => {
    if (switching.has(name)) return;
    setSwitching((pending) => new Map(pending).set(name, on));
    const failed = await save({ setAgentMcpServerOff: { name, off: !on } });
    setSwitching((pending) => new Map([...pending].filter(([other]) => other !== name)));
    if (failed !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change {server}", { server: name }),
          description: failed,
        }),
      );
    }
  };
  const switchFor = (name: string) => ({
    on: switching.get(name) ?? !isAgentMcpServerOff(current, name),
    disabled: agentSwitch.disabled,
    onChange: (on: boolean) => void setOn(name, on),
  });
  const unread = query.data.unread ?? [];
  const filter =
    agents.length < 2 ? undefined : (
      <Select
        value={shown}
        onValueChange={(value) => {
          if (value !== null) setAgentFilter(value);
        }}
      >
        <SelectTrigger aria-label={gt("Show servers from")} className="min-w-40" size="sm">
          <SelectValue>
            {shown === ALL_AGENTS ? (
              <T>All agents</T>
            ) : (
              <AgentOption source={agents.find(({ driver }) => driver === shown)} />
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={ALL_AGENTS}>
            <T>All agents</T>
          </SelectItem>
          {agents.map((source) => (
            <SelectItem key={source.driver} value={source.driver}>
              <AgentOption source={source} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  return section(
    <>
      {agentSwitch.supported && agentSwitch.lockedReason !== undefined ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {agentSwitch.lockedReason}
        </p>
      ) : null}
      {servers.length > 0 || (agentSwitch.supported && unlisted.length > 0) ? (
        <ul
          ref={listRef}
          tabIndex={-1}
          aria-label={title}
          className="@container/agents divide-y divide-border/50 outline-none"
        >
          {servers.map((server) => {
            const choice = agentSwitch.supported ? agentMcpServerSwitch(current, server) : null;
            return (
              <AgentMcpServerRow
                key={`${server.name}\n${formatAgentSourcesDetail(server.sources)}`}
                server={server}
                added={isAgentMcpServerAdded(server, configs)}
                disabled={disabledReason !== undefined}
                {...(choice && {
                  control: { ...switchFor(server.name), stillStartedBy: choice.stillStartedBy },
                })}
                onAdd={() =>
                  dialog.open({
                    kind: "import",
                    name: suggestMcpServerName(server.name, new Set(Object.keys(configs))),
                    server,
                  })
                }
              />
            );
          })}
          {agentSwitch.supported
            ? unlisted.map((name) => (
                <UnlistedAgentMcpServerRow key={name} name={name} control={switchFor(name)} />
              ))
            : null}
        </ul>
      ) : unread.length > 0 ? null : (
        <SettingsRow
          title={<T>No MCP servers found</T>}
          description={
            <T>
              None of Claude, Codex, Cursor, Kiro, Antigravity or fx names one in its own config.
            </T>
          }
        />
      )}
      {unread.length === 0 ? null : (
        <ul className="grid gap-1 px-3 py-2.5 text-xs text-warning-foreground sm:px-4">
          {unread.map((file) => (
            <li key={file.file} className="wrap-anywhere">
              <UnreadFileText file={file} />
            </li>
          ))}
        </ul>
      )}
    </>,
    filter,
  );
}

function UnreadFileText({ file: { agent, file, reason } }: { readonly file: UnreadAgentMcpFile }) {
  const gt = useGT();
  switch (reason) {
    case "too-large":
      return gt("{agent}'s servers are not listed: {file} is too large.", { agent, file });
    case "invalid":
      return gt("{agent}'s servers are not listed: {file} has a mistake in it.", { agent, file });
    case "unreadable":
      return gt("{agent}'s servers are not listed: {file} can't be opened.", { agent, file });
  }
}

interface AgentMcpServerControl {
  readonly on: boolean;
  readonly disabled: boolean;
  readonly onChange: (on: boolean) => void;
}

function AgentMcpServerSwitch({
  name,
  control: { on, disabled, onChange },
}: {
  readonly name: string;
  readonly control: AgentMcpServerControl;
}) {
  const gt = useGT();
  return (
    <Switch
      checked={on}
      disabled={disabled}
      aria-label={gt("Use {server} in {appName}", { server: name, appName: APP_BASE_NAME })}
      onCheckedChange={onChange}
    />
  );
}

/** A server turned off that no config file names any more, or one only the agent knows about. */
function UnlistedAgentMcpServerRow({
  name,
  control,
}: {
  readonly name: string;
  readonly control: AgentMcpServerControl;
}) {
  return (
    <li className="flex min-h-11 items-center justify-between gap-3 px-3 py-2 sm:px-4">
      <div className="min-w-0">
        <p dir="ltr" className="text-sm font-medium wrap-anywhere text-muted-foreground">
          {name}
        </p>
        <p className="text-xs text-muted-foreground">
          <T>Turned off. It isn't in the config files read here.</T>
        </p>
      </div>
      <AgentMcpServerSwitch name={name} control={control} />
    </li>
  );
}

function AgentMcpServerRow({
  server,
  added,
  disabled,
  control,
  onAdd,
}: {
  readonly server: AgentMcpServer;
  readonly added: boolean;
  readonly disabled: boolean;
  /** Absent when no agent that names the server can start without it. */
  readonly control?: AgentMcpServerControl & { readonly stillStartedBy: ReadonlyArray<string> };
  readonly onAdd: () => void;
}) {
  const gt = useGT();
  const { name, sources, transport } = server;
  const quiet = added || transport === undefined || control?.on === false;
  const summary = transport && mcpServerTransportSummary(transport);
  return (
    <li className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2 sm:px-4 @min-[36rem]/agents:grid-cols-[10rem_minmax(0,1fr)_9rem_9rem]">
      <SharedTooltipTrigger
        render={
          <span
            dir="ltr"
            className={cn(
              "max-w-full min-w-0 justify-self-start truncate text-sm font-medium",
              quiet && "text-muted-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
      <div className="col-start-1 row-start-2 min-w-0 @min-[36rem]/agents:col-start-2 @min-[36rem]/agents:row-start-1">
        {summary === undefined ? (
          <p className="text-xs leading-5 text-muted-foreground">
            {gt("Uses SSE, which {appName} doesn't support.", { appName: APP_BASE_NAME })}
          </p>
        ) : (
          <SharedTooltipTrigger
            render={
              <span
                dir="ltr"
                className="block w-fit max-w-full truncate font-mono text-xs leading-5 text-muted-foreground"
              />
            }
            label={summary}
            align="start"
            variant="code"
          >
            {summary}
          </SharedTooltipTrigger>
        )}
        {control?.on === false ? (
          <p className="text-xs text-muted-foreground">
            {control.stillStartedBy.length === 0
              ? gt("Turned off in {appName}", { appName: APP_BASE_NAME })
              : gt("Turned off in {appName}, but {agents} still starts it", {
                  appName: APP_BASE_NAME,
                  agents: control.stillStartedBy.join(", "),
                })}
          </p>
        ) : null}
      </div>
      <div className="col-start-1 row-start-3 min-w-0 @min-[36rem]/agents:col-start-3 @min-[36rem]/agents:row-start-1">
        <SharedTooltipTrigger
          render={
            <span
              tabIndex={0}
              className="flex w-fit max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
          label={formatAgentSourcesDetail(sources)}
          className="whitespace-pre-line"
        >
          <AgentIcons sources={sources} />
          <bdi className="truncate">{formatAgentSourcesCompact(sources)}</bdi>
        </SharedTooltipTrigger>
      </div>
      <div className="col-start-2 row-span-3 row-start-1 flex items-center justify-end gap-3 text-xs text-muted-foreground @min-[36rem]/agents:col-start-4 @min-[36rem]/agents:row-span-1">
        {added ? (
          <span className="inline-flex items-center gap-1">
            <CheckIcon aria-hidden className="size-3.5 shrink-0" />
            <T context="an agent's MCP server that is already in the app's settings">Added</T>
          </span>
        ) : transport === undefined ? (
          <T context="an agent's MCP server that can't be copied">Unsupported</T>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            aria-label={gt("Add {server} to {appName}", { server: name, appName: APP_BASE_NAME })}
            onClick={onAdd}
          >
            <T context="verb, copies an agent's MCP server into the app's settings">Add</T>
          </Button>
        )}
        {control === undefined ? null : <AgentMcpServerSwitch name={name} control={control} />}
      </div>
    </li>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({ sources }: { readonly sources: ReadonlyArray<AgentMcpServerSource> }) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center gap-1">
      {agents.map((source) => (
        <AgentIcon key={source.driver} source={source} />
      ))}
    </span>
  );
}

function AgentIcon({ source }: { readonly source: AgentMcpServerSource }) {
  return (
    <ProviderInstanceIcon
      driverKind={source.driver}
      displayName={source.agent}
      badgeContent="none"
      iconClassName="size-3.5"
    />
  );
}

/** An agent with its logo, as the filter lists it. */
function AgentOption({ source }: { readonly source: AgentMcpServerSource | undefined }) {
  if (source === undefined) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <AgentIcon source={source} />
      {source.agent}
    </span>
  );
}
