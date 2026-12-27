import { useAtomValue } from "@effect/atom-react";
import {
  configOf,
  inheritedMcpServers,
  mcpServerConfigs,
  mcpServerConflict,
  mcpServerStatus,
  type McpServerStatus,
  removeMcpServerPatch,
  switchMcpServerPatch,
} from "@t3tools/client-runtime/tools-settings";
import {
  isManagedSettingPath,
  mcpServerTransportSummary,
  type EnvironmentId,
  type McpServerConfig,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  KeyRoundIcon,
  type LucideIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { Fragment, type ReactNode, useRef, useState } from "react";

import { APP_BASE_NAME } from "~/branding";
import { cn } from "~/lib/utils";
import { useDocumentReturn } from "../../hooks/useDocumentReturn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { McpServerIcon, useMcpServerIcons } from "../mcp/McpServerIcon";
import { startMcpSignIn } from "../mcp/mcpSignInFlow";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { McpFailuresSection } from "./McpFailuresSection";
import { useMcpServerDialog } from "./McpServerDialog";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { AgentMcpServersSection } from "./AgentMcpServersSection";
import { useSearchableSetting } from "./settingsSearch";
import { useMcpServerAccess } from "./useMcpServerAccess";
import { readMcpSettings, useMcpServerSave, useMcpServerSignOut } from "./useMcpServerSave";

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
        <Fragment key={environmentId}>
          <McpFailuresSection environmentId={environmentId} projectIds={null} />
          <McpServersSection environmentId={environmentId} searchTarget />
          <AgentMcpServersSection environmentId={environmentId} />
        </Fragment>
      ) : (
        <Fragment key={environmentId}>
          <McpFailuresSection
            environmentId={environmentId}
            projectIds={projects.map((project) => project.id)}
          />
          {projects.map((project, index) => (
            <McpServersSection
              key={project.id}
              environmentId={environmentId}
              project={project}
              showFolder={projects.length > 1}
              searchTarget={index === 0}
            />
          ))}
        </Fragment>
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
  const m = useMessages();
  const section = useSearchableSetting()("mcp-servers");
  const projectId = project?.id;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const { signIn, canAskAgain, policy, managed, allLocked, disabledReason } = useMcpServerAccess(
    environmentId,
    projectId,
  );
  const save = useMcpServerSave(environmentId);
  const signOut = useMcpServerSignOut(environmentId);
  const [signingOut, setSigningOut] = useState<ReadonlySet<string>>(new Set());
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
  const ownConfigs = mcpServerConfigs(settings, projectId);
  const hasSignIns = (configs: Readonly<Record<string, McpServerConfig>>) =>
    signIn.listed && Object.values(configs).some(({ transport }) => transport.type === "http");
  const ownSignIns = useEnvironmentQuery(
    hasSignIns(ownConfigs)
      ? serverEnvironment.mcpGatewayServers({
          environmentId,
          input: projectId === undefined ? {} : { projectId },
        })
      : null,
    m,
  );
  const inheritedConfigs =
    settings === null || projectId === undefined ? {} : inheritedMcpServers(settings, projectId);
  const inheritedSignIns = useEnvironmentQuery(
    hasSignIns(inheritedConfigs)
      ? serverEnvironment.mcpGatewayServers({ environmentId, input: {} })
      : null,
    m,
  );
  const ownIcons = useMcpServerIcons(environmentId, projectId);
  const environmentIcons = useMcpServerIcons(environmentId);
  // Another window or device can sign in or out, which settings don't record.
  useDocumentReturn(true, () => {
    ownSignIns.refresh();
    inheritedSignIns.refresh();
  });
  if (settings === null) return null;
  const own = Object.entries(ownConfigs).toSorted(byName);
  const inherited = Object.entries(inheritedConfigs).toSorted(byName);
  const listFailures = new Set(
    [ownSignIns.error, inheritedSignIns.error].filter((error) => error !== null),
  );
  // An environment that doesn't know the project answers with its own servers.
  const ownListed =
    ownSignIns.data?.projectId === projectId ? (ownSignIns.data?.servers ?? null) : null;

  const iconOf = (name: string, ownServer: boolean) =>
    (ownServer ? ownIcons : environmentIcons).get(name);
  // Until one is found the list has no icon column, so names never sit out of line.
  const showIcons =
    own.some(([name]) => iconOf(name, true)) || inherited.some(([name]) => iconOf(name, false));

  const hasHttpServer = [...own, ...inherited].some(
    ([, { transport }]) => transport.type === "http",
  );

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
          : // The environment forgets the server's sign-in with it.
            await save(removeMcpServerPatch(name, projectId));
    setBusy(false);
    closeRemoval();
    if (failed !== null) {
      showFailure(gt("Could not remove {server}", { server: name }), failed);
      return;
    }
    toastManager.add({ type: "success", title: gt("Removed {server}", { server: name }) });
  };

  const leave = async (name: string) => {
    if (signingOut.has(name)) return;
    setSigningOut((current) => new Set(current).add(name));
    const failed = await signOut(name, projectId);
    setSigningOut((current) => new Set([...current].filter((other) => other !== name)));
    if (failed !== null) {
      showFailure(gt("Could not sign out of {server}", { server: name }), failed);
    } else {
      toastManager.add({ type: "success", title: gt("Signed out of {server}", { server: name }) });
    }
  };

  const askAgain = async (name: string) => {
    const latest = readMcpSettings(environmentId)?.dismissedMcpSignIns ?? [];
    const failed = await save({
      dismissedMcpSignIns: latest.filter((dismissed) => dismissed !== name),
    });
    if (failed !== null) {
      showFailure(gt("Could not change {server}", { server: name }), failed);
    }
  };

  /** A server's sign-in, with what can be done about it here. */
  const signInRow = (name: string, config: McpServerConfig, ownServer: boolean) => {
    const query = ownServer ? ownSignIns : inheritedSignIns;
    const servers = ownServer ? ownListed : (query.data?.servers ?? null);
    const listed = servers?.find((server) => server.name === name);
    const status = mcpServerStatus(config, listed);
    if (config.transport.type === "http" && (!signIn.listed || query.error !== null)) return null;
    const canAct = ownServer && signIn.canManage && listed !== undefined && status !== "checking";
    return (
      <McpServerSignIn
        name={name}
        status={status}
        muted={
          config.transport.type === "http" &&
          status !== "signed-in" &&
          settings.dismissedMcpSignIns.includes(name)
        }
        {...(canAskAgain ? { onAskAgain: () => void askAgain(name) } : {})}
        {...(canAct && listed.signIn === "signed-in"
          ? { busy: signingOut.has(name), onSignOut: () => void leave(name) }
          : {})}
        {...(canAct && status === "needs-sign-in"
          ? {
              onSignIn: () =>
                void startMcpSignIn({
                  environmentId,
                  server: name,
                  address: listed.summary,
                  projectId,
                }),
            }
          : {})}
        {...(status === "unreachable" || status === "untrusted-certificate"
          ? { busy: query.isPending, onCheck: query.refresh }
          : {})}
      />
    );
  };

  const row = (name: string, config: McpServerConfig, ownServer: boolean) => {
    const locked = isManagedSettingPath(policy, `mcpServers.${name}`);
    return (
      <McpServerRow
        key={name}
        name={name}
        config={config}
        icon={
          showIcons ? (
            <McpServerIcon
              src={iconOf(name, ownServer)}
              command={config.transport.type === "stdio"}
            />
          ) : null
        }
        enabled={switching.get(name) ?? config.enabled}
        disabled={disabledReason !== undefined || locked}
        note={locked && !allLocked ? managed : undefined}
        signIn={signInRow(name, config, ownServer)}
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
      {signIn.unavailableReason === undefined || !hasHttpServer ? null : (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {signIn.unavailableReason}
        </p>
      )}
      {[...listFailures].map((failure) => (
        <p key={failure} role="alert" className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>Could not check the sign-ins.</T> {failure}{" "}
          <InlineButton
            onClick={() => {
              ownSignIns.refresh();
              inheritedSignIns.refresh();
            }}
          >
            <T>Try again</T>
          </InlineButton>
        </p>
      ))}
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
            "A switch here changes only this project. Select All projects to edit these servers or sign in to them.",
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
  icon,
  enabled,
  disabled,
  note,
  signIn,
  onSwitch,
  onEdit,
  onRemove,
}: {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly icon: ReactNode;
  readonly enabled: boolean;
  readonly disabled: boolean;
  /** Why only this server can't be changed. */
  readonly note: string | undefined;
  readonly signIn: ReactNode;
  readonly onSwitch: (enabled: boolean) => void;
  /** Absent for a server the environment owns, which a project can only switch. */
  readonly onEdit?: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const summary = mcpServerTransportSummary(config.transport);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2 sm:px-4 @min-[36rem]/tools:grid-cols-[12rem_minmax(0,1fr)_auto]">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <SharedTooltipTrigger
          render={
            <span
              dir="ltr"
              className={cn(
                "min-w-0 truncate text-sm font-medium",
                !enabled && "text-muted-foreground",
              )}
            />
          }
          label={name}
          align="start"
        >
          {name}
        </SharedTooltipTrigger>
      </div>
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
        {signIn}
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

const STATUS_ICONS: Partial<Record<McpServerStatus, LucideIcon>> = {
  "signed-in": CheckIcon,
  "needs-sign-in": KeyRoundIcon,
  unreachable: CircleAlertIcon,
  "untrusted-certificate": CircleAlertIcon,
  "cannot-sign-in": CircleAlertIcon,
};

function McpServerSignIn({
  name,
  status,
  busy = false,
  muted,
  onAskAgain,
  onSignIn,
  onSignOut,
  onCheck,
}: {
  readonly name: string;
  readonly status: McpServerStatus | undefined;
  readonly busy?: boolean;
  /** Someone chose not to be asked for its sign-in in threads. */
  readonly muted: boolean;
  readonly onAskAgain?: () => void;
  readonly onSignIn?: () => void;
  readonly onSignOut?: () => void;
  readonly onCheck?: () => void;
}) {
  const gt = useGT();
  const labels: Record<McpServerStatus, string> = {
    checking: gt("Checking the sign-in…"),
    local: gt("Runs on this environment"),
    "signed-in": gt("Signed in"),
    "needs-sign-in": gt("Needs a sign-in"),
    headers: gt("Uses its headers"),
    "no-sign-in": gt("Needs no sign-in"),
    unreachable: gt("No answer"),
    "untrusted-certificate": gt("Untrusted certificate"),
    "cannot-sign-in": gt("Can't sign in"),
    "variable-address": gt("Can't sign in"),
  };
  const details: Partial<Record<McpServerStatus, string>> = {
    unreachable: gt("The environment could not reach it to ask about a sign-in."),
    "untrusted-certificate": gt(
      "The environment does not trust its TLS certificate. For a private certificate authority, set {variable} to its PEM file where {appName} runs, then restart {appName}.",
      { variable: "NODE_EXTRA_CA_CERTS", appName: APP_BASE_NAME },
    ),
    "cannot-sign-in": gt(
      "A sign-in needs an https:// address, and every environment variable the server uses must be set.",
    ),
    "variable-address": gt("To use a sign-in, write the URL without variables."),
  };
  if (status === undefined && onSignOut === undefined && !muted) return null;
  const Icon = status && STATUS_ICONS[status];
  const detail = status && details[status];
  return (
    <div className="grid gap-0.5 pt-0.5 text-xs text-muted-foreground">
      <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
        {status === undefined ? null : (
          <span className="flex items-center gap-1.5">
            {status === "checking" ? <Spinner size="sm" tone="muted" /> : null}
            {Icon ? (
              <Icon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0",
                  status === "signed-in" ? "text-success-foreground" : "text-warning-foreground",
                )}
              />
            ) : null}
            {labels[status]}
          </span>
        )}
        {onSignIn === undefined ? null : (
          <Button
            size="xs"
            aria-label={gt("Sign in to {server}", { server: name })}
            onClick={onSignIn}
          >
            <T>Sign in</T>
          </Button>
        )}
        {onSignOut === undefined ? null : (
          <InlineButton
            disabled={busy}
            aria-label={gt("Sign out of {server}", { server: name })}
            onClick={onSignOut}
          >
            {busy ? <T>Signing out…</T> : <T>Sign out</T>}
          </InlineButton>
        )}
        {onCheck === undefined ? null : (
          <InlineButton
            disabled={busy}
            aria-label={gt("Check {server} again", { server: name })}
            onClick={onCheck}
          >
            {busy ? <T>Checking…</T> : <T>Check again</T>}
          </InlineButton>
        )}
      </div>
      {detail === undefined ? null : <p>{detail}</p>}
      {muted ? (
        <p className="flex flex-wrap items-center gap-x-2">
          <T>Threads don't ask for its sign-in.</T>
          {onAskAgain === undefined ? null : (
            <InlineButton
              aria-label={gt("Ask to sign in to {server} again", { server: name })}
              onClick={onAskAgain}
            >
              <T>Ask again</T>
            </InlineButton>
          )}
        </p>
      ) : null}
    </div>
  );
}
