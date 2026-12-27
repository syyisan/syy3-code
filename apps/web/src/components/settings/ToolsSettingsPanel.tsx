import { useAtomValue } from "@effect/atom-react";
import {
  configOf,
  inheritedMcpServers,
  mcpServerConfigs,
  mcpServerConflict,
  removeMcpServerPatch,
  switchMcpServerPatch,
} from "@t3tools/client-runtime/tools-settings";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  type EnvironmentId,
  type McpServerConfig,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { APP_BASE_NAME } from "~/branding";
import { cn } from "~/lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { useMcpServerDialog } from "./McpServerDialog";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { readMcpSettings, useMcpServerSave } from "./useMcpServerSave";

/** Settings → Tools: the MCP servers syy3code gives an environment's agents, or a project's. */
export function ToolsSettingsPanel() {
  const { environment, scope, configPending } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        {configPending ? (
          <SettingsLoadingNotice />
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Connect an environment to set up its MCP servers.</T>
          </p>
        )}
      </SettingsPageContainer>
    );
  }
  const { environmentId } = environment;
  // One entry, or one per checkout the project has on this environment.
  const projects =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : null;
  return (
    <SettingsPageContainer>
      {projects === null ? (
        <McpServersSection key={environmentId} environmentId={environmentId} searchTarget />
      ) : (
        projects.map((project, index) => (
          <McpServersSection
            key={`${environmentId}:${project.id}`}
            environmentId={environmentId}
            project={project}
            showFolder={projects.length > 1}
            searchTarget={index === 0}
          />
        ))
      )}
    </SettingsPageContainer>
  );
}

const byName = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) =>
  left.localeCompare(right);

function McpServersSection({
  environmentId,
  project,
  showFolder = false,
  searchTarget,
}: {
  readonly environmentId: EnvironmentId;
  /** Set for one project's servers; the environment's otherwise. */
  readonly project?: { readonly id: ProjectId; readonly workspaceRoot: string };
  readonly showFolder?: boolean;
  /** Settings search and links jump to this section. */
  readonly searchTarget: boolean;
}) {
  const gt = useGT();
  const section = useSearchableSetting()("mcp-servers");
  const projectId = project?.id;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) =>
      config?.environment.capabilities.agentTools === true &&
      (projectId === undefined || config.environment.capabilities.projectMcpServerEdits === true),
  );
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const managed = policy && gt("Managed by {organization}.", { organization: policy.organization });
  // A lock on the environment's servers holds in projects too. One on a single server leaves the rest.
  const allLocked = policy?.lockedSettings.includes("mcpServers") === true;
  const disabledReason = !supported
    ? gt("This environment does not support this setting. Update {appName} on it.", {
        appName: APP_BASE_NAME,
      })
    : !canManageProviders || !canWriteSettings
      ? gt(
          "This connection can only view these servers. Changing them needs permission to manage providers and to change settings.",
        )
      : allLocked
        ? managed
        : undefined;
  const save = useMcpServerSave(environmentId);
  const dialog = useMcpServerDialog({ environmentId, disabledReason });
  const addButton = useRef<HTMLButtonElement>(null);
  const [switching, setSwitching] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Kept while the dialog closes, so its text stays.
  const [removal, setRemoval] = useState<{
    readonly open: boolean;
    readonly name: string;
    readonly config: McpServerConfig;
  } | null>(null);
  const closeRemoval = () => setRemoval((current) => current && { ...current, open: false });
  const [busy, setBusy] = useState(false);
  if (settings === null) return null;
  const own = Object.entries(mcpServerConfigs(settings, projectId)).toSorted(byName);
  const inherited =
    projectId === undefined
      ? []
      : Object.entries(inheritedMcpServers(settings, projectId)).toSorted(byName);

  const showFailure = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  const setEnabled = async (name: string, config: McpServerConfig, enabled: boolean) => {
    if (switching.has(name)) return;
    const latest = readMcpSettings(environmentId);
    const title = gt("Could not change {server}", { server: name });
    const listed =
      latest === null
        ? undefined
        : (configOf(mcpServerConfigs(latest, projectId), name) ??
          (projectId === undefined
            ? undefined
            : configOf(inheritedMcpServers(latest, projectId), name)));
    const patch =
      latest === null || mcpServerConflict(config, listed) !== undefined
        ? null
        : switchMcpServerPatch(latest, name, enabled, projectId);
    if (patch === null) {
      showFailure(title, gt("This MCP server was changed elsewhere."));
      return;
    }
    setSwitching((current) => new Map(current).set(name, enabled));
    const failed = await save(patch);
    setSwitching((current) => {
      const next = new Map(current);
      next.delete(name);
      return next;
    });
    if (failed !== null) showFailure(title, failed);
  };

  const remove = async () => {
    if (removal === null || busy) return;
    const { name, config } = removal;
    const latest = configOf(mcpServerConfigs(readMcpSettings(environmentId), projectId), name);
    const conflict = mcpServerConflict(config, latest);
    setBusy(true);
    const failed =
      conflict === "changed"
        ? gt("This MCP server was changed elsewhere.")
        : conflict === "removed"
          ? null
          : await save(removeMcpServerPatch(name, projectId));
    setBusy(false);
    closeRemoval();
    if (failed !== null) {
      showFailure(gt("Could not remove {server}", { server: name }), failed);
      return;
    }
    toastManager.add({ type: "success", title: gt("Removed {server}", { server: name }) });
  };

  const row = (name: string, config: McpServerConfig, ownServer: boolean) => {
    const locked = isManagedSettingPath(policy, `mcpServers.${name}`);
    return (
      <McpServerRow
        key={name}
        name={name}
        config={config}
        enabled={switching.get(name) ?? config.enabled}
        disabled={disabledReason !== undefined || locked}
        note={locked && !allLocked ? managed : undefined}
        onSwitch={(enabled) => void setEnabled(name, config, enabled)}
        {...(ownServer
          ? {
              onEdit: () => dialog.open({ kind: "edit", name, config, projectId }),
              onRemove: () => setRemoval({ open: true, name, config }),
            }
          : {})}
      />
    );
  };

  return (
    <SettingsSection
      {...(searchTarget ? { id: section.id } : {})}
      title={section.title}
      description={
        <>
          {gt("Changes apply from an agent's next message, once its background work is done.")}
          {project !== undefined && showFolder ? (
            <span dir="ltr" className="block truncate font-mono">
              {project.workspaceRoot}
            </span>
          ) : null}
        </>
      }
      headerAction={
        <Button
          ref={addButton}
          size="sm"
          variant="outline"
          disabled={disabledReason !== undefined}
          onClick={() => dialog.open({ kind: "add", projectId })}
        >
          <PlusIcon aria-hidden />
          <T>Add server</T>
        </Button>
      }
    >
      {disabledReason === undefined ? null : (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">{disabledReason}</p>
      )}
      {own.length > 0 ? (
        <McpServerList
          {...(projectId === undefined ? {} : { heading: gt("Only in this project") })}
        >
          {own.map(([name, config]) => row(name, config, true))}
        </McpServerList>
      ) : inherited.length > 0 ? null : (
        <SettingsRow
          title={<T>No MCP servers</T>}
          description={
            projectId === undefined ? (
              <T>Add one here, and every agent in this environment gets it.</T>
            ) : (
              <T>Add one here, and only agents working in this project get it.</T>
            )
          }
        />
      )}
      {inherited.length === 0 ? null : (
        <McpServerList
          heading={gt("From the environment")}
          description={gt(
            "A switch here changes only this project. Select All projects to edit these servers.",
          )}
        >
          {inherited.map(([name, config]) => row(name, config, false))}
        </McpServerList>
      )}
      {dialog.dialog}
      <AlertDialog
        open={removal?.open === true}
        onOpenChange={(open) => {
          if (!open && !busy) closeRemoval();
        }}
      >
        <AlertDialogPopup
          // The button that opened it goes with the server.
          finalFocus={() =>
            removal !== null &&
            configOf(mcpServerConfigs(readMcpSettings(environmentId), projectId), removal.name)
              ? true
              : addButton.current
          }
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Remove {server}?", { server: removal?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {projectId === undefined
                ? gt(
                    "Agents stop getting it from {appName}, and the secrets saved for it are deleted.",
                    { appName: APP_BASE_NAME },
                  )
                : removal !== null && configOf(settings.mcpServers, removal.name) !== undefined
                  ? gt(
                      "The secrets saved for it are deleted, and this project goes back to the environment's server of the same name.",
                    )
                  : gt(
                      "Agents in this project stop getting it, and the secrets saved for it are deleted.",
                    )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void remove()}
            >
              <T context="verb, deletes an MCP server">Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function McpServerList({
  heading,
  description,
  children,
}: {
  readonly heading?: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="@container/tools">
      {heading === undefined ? null : (
        <div className="grid gap-0.5 px-3 pt-3 pb-1 sm:px-4">
          <h3 className="text-xs font-medium text-muted-foreground">{heading}</h3>
          {description === undefined ? null : (
            <p className="text-xs text-muted-foreground">{description}</p>
          )}
        </div>
      )}
      <ul className="divide-y divide-border/50" {...(heading && { "aria-label": heading })}>
        {children}
      </ul>
    </div>
  );
}

function McpServerRow({
  name,
  config,
  enabled,
  disabled,
  note,
  onSwitch,
  onEdit,
  onRemove,
}: {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly enabled: boolean;
  readonly disabled: boolean;
  /** Why only this server can't be changed. */
  readonly note: string | undefined;
  readonly onSwitch: (enabled: boolean) => void;
  /** Absent for a server the environment owns, which a project can only switch. */
  readonly onEdit?: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const summary = mcpServerTransportSummary(config.transport);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2 sm:px-4 @min-[36rem]/tools:grid-cols-[12rem_minmax(0,1fr)_auto]">
      <SharedTooltipTrigger
        render={
          <span
            dir="ltr"
            className={cn(
              "min-w-0 justify-self-start max-w-full truncate text-sm font-medium",
              !enabled && "text-muted-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
      <div className="col-start-1 row-start-2 min-w-0 @min-[36rem]/tools:col-start-2 @min-[36rem]/tools:row-start-1">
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
        {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
      <div className="col-start-2 row-span-2 row-start-1 flex items-center gap-1 @min-[36rem]/tools:col-start-3 @min-[36rem]/tools:row-span-1">
        {onEdit === undefined || onRemove === undefined ? null : (
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={disabled}
              aria-label={gt("Edit {server}", { server: name })}
              onClick={onEdit}
            >
              <PencilIcon aria-hidden />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost-destructive"
              disabled={disabled}
              aria-label={gt("Remove {server}", { server: name })}
              onClick={onRemove}
            >
              <Trash2Icon aria-hidden />
            </Button>
          </>
        )}
        <span className="flex ps-2">
          <Switch
            checked={enabled}
            disabled={disabled}
            aria-label={name}
            onCheckedChange={onSwitch}
          />
        </span>
      </div>
    </li>
  );
}
