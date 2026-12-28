import {
  agentMcpServerImport,
  draftConfig,
  draftProblem,
  draftProblemCopy,
  draftStartup,
  initialDraft,
  keepsSavedClientSecret,
  keepsSavedValue,
  newVariableDraft,
  secretsLeftBehind,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerFormMode,
  type McpOAuthDraft,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import {
  configOf,
  mcpServerConfigs,
  mcpServerConflict,
  saveMcpServerPatch,
} from "@t3tools/client-runtime/tools-settings";
import type { AgentMcpServer, EnvironmentId } from "@t3tools/contracts";
import { hasMcpVariable } from "@t3tools/shared/agentTools";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";

import { APP_BASE_NAME } from "~/branding";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { ArgumentRows } from "./ArgumentRows";
import { useMcpServerAccess } from "./useMcpServerAccess";
import { readMcpSettings, useAgentMcpServerImport, useMcpServerSave } from "./useMcpServerSave";

/** Adding and editing the MCP servers of an environment, or of one of its projects. */
export function useMcpServerDialog(options: {
  readonly environmentId: EnvironmentId;
  /** Why nothing can be saved now, which can start while the dialog is open. */
  readonly disabledReason: string | undefined;
  /** Takes focus after a save, for a button that goes away once its server is added. */
  readonly savedFocus?: RefObject<HTMLElement | null>;
}) {
  const saved = useRef(false);
  const [session, setSession] = useState<{
    readonly mode: McpServerFormMode;
    readonly id: number;
  } | null>(null);
  // Never reset, so a save that finishes late can't match a dialog opened after it.
  const sessions = useRef(0);
  const dialog = (
    <Dialog
      open={session !== null}
      onOpenChange={(next) => {
        if (!next) setSession(null);
      }}
    >
      <DialogPopup
        className="max-w-xl"
        {...(options.savedFocus && {
          finalFocus: () => (saved.current ? options.savedFocus?.current : true),
        })}
      >
        {session === null ? null : (
          <McpServerForm
            key={session.id}
            mode={session.mode}
            environmentId={options.environmentId}
            disabledReason={options.disabledReason}
            onSaved={() => {
              saved.current = true;
            }}
            // A save that finishes after this dialog was replaced leaves the new one open.
            onClose={() => setSession((current) => (current?.id === session.id ? null : current))}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
  return {
    open: (mode: McpServerFormMode) => {
      saved.current = false;
      setSession({ mode, id: ++sessions.current });
    },
    dialog,
  };
}

function McpServerForm({
  mode,
  environmentId,
  disabledReason,
  onSaved,
  onClose,
}: {
  readonly mode: McpServerFormMode;
  readonly environmentId: EnvironmentId;
  readonly disabledReason: string | undefined;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const save = useMcpServerSave(environmentId);
  const importServer = useAgentMcpServerImport(environmentId);
  const { signIn, startup } = useMcpServerAccess(environmentId, mode.projectId);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const configs = mcpServerConfigs(settings, mode.projectId);
  const [draft, setDraft] = useState(() => initialDraft(mode, settings));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Once the server is gone it stays gone here, so a replacement with its name is never overwritten.
  const [removed, setRemoved] = useState(false);
  const conflictIn = (servers: typeof configs) =>
    mode.kind === "edit" ? mcpServerConflict(mode.config, configOf(servers, mode.name)) : undefined;
  // This form's own save can reach the settings before its response does.
  const current = saving || settings === null ? undefined : conflictIn(configs);
  if (!removed && current === "removed") setRemoved(true);
  const conflict = removed ? "removed" : current;
  const takenNames = (servers: typeof configs) =>
    new Set(mode.kind === "edit" ? [] : Object.keys(servers));
  const problem = attempted ? draftProblem(draft, takenNames(configs)) : undefined;
  const leftBehind = secretsLeftBehind(draft);
  const replacesInherited =
    mode.projectId !== undefined &&
    configOf(settings?.mcpServers ?? {}, draft.name.trim()) !== undefined;

  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((previous) => ({ ...previous, ...patch }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    update({
      variables: draft.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    });

  const submit = async () => {
    if (saving || removed || disabledReason !== undefined) return;
    const latest = mcpServerConfigs(readMcpSettings(environmentId), mode.projectId);
    if (draftProblem(draft, takenNames(latest)) !== undefined) {
      flushSync(() => setAttempted(true));
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    if (conflictIn(latest) !== undefined) return;
    setSaving(true);
    setFailure(null);
    const name = draft.name.trim();
    const imported = mode.kind === "import" ? agentMcpServerImport(draft, mode.server) : undefined;
    const failed = await (imported === undefined
      ? save(
          saveMcpServerPatch(
            name,
            draftConfig(draft, configOf(latest, name)),
            mode.projectId,
            // A policy that decides it would refuse the whole save.
            startup.supported && !startup.disabled ? draftStartup(draft) : undefined,
          ),
        )
      : importServer(imported));
    setSaving(false);
    if (failed !== null) {
      setFailure(failed);
      return;
    }
    onSaved();
    onClose();
    toastManager.add({
      type: "success",
      title:
        mode.kind === "edit"
          ? gt("Saved {server}", { server: name })
          : gt("Added {server}", { server: name }),
    });
  };

  const http = draft.kind === "http";
  const alert =
    disabledReason ??
    (conflict === "removed"
      ? gt("This MCP server no longer exists.")
      : conflict === "changed"
        ? gt("This MCP server was changed elsewhere. Close this and open it again to edit it.")
        : failure);
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {mode.kind === "add"
            ? gt("Add an MCP server")
            : mode.kind === "edit"
              ? gt("Edit {server}", { server: mode.name })
              : gt("Add {server} to {appName}", {
                  server: mode.server.name,
                  appName: APP_BASE_NAME,
                })}
        </DialogTitle>
        <DialogDescription>
          {mode.kind === "import" ? (
            <T>Every agent in this environment gets it. The agent's own config stays as it is.</T>
          ) : mode.projectId === undefined ? (
            <T>Every agent in this environment gets it.</T>
          ) : (
            <T>Only agents working in this project get it.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          ref={formRef}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {mode.kind === "import" ? <ImportNotes server={mode.server} /> : null}
          <Field
            label={<T>Name</T>}
            problem={problem?.field === "name" ? problem : undefined}
            hint={
              mode.kind === "add" && replacesInherited ? (
                <T>This replaces the environment's server of the same name in this project.</T>
              ) : undefined
            }
          >
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={draft.name}
                disabled={mode.kind === "edit"}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => update({ name: event.target.value })}
              />
            )}
          </Field>
          {mode.kind === "add" ? (
            <ToggleGroup
              aria-label={gt("How agents reach it")}
              value={[draft.kind]}
              onValueChange={(values) => {
                const kind = values[0];
                if (kind === "stdio" || kind === "http") update({ kind });
              }}
            >
              <ToggleGroupItem value="stdio">
                <T context="noun, the command line that starts an MCP server">Command</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="http">
                <T>URL</T>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {http ? (
            <>
              <Field
                label={<T>URL</T>}
                problem={problem?.field === "url" ? problem : undefined}
                hint={
                  mode.kind === "import" ? (
                    <span className="text-warning-foreground">
                      <T>
                        The URL stays readable in settings. Check that no key or token is left in
                        it.
                      </T>
                    </span>
                  ) : (
                    <T>
                      The URL stays readable in settings, so don't put a key or token in it. Use a
                      header below.
                    </T>
                  )
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    dir="ltr"
                    value={draft.url}
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://"
                    onChange={(event) => update({ url: event.target.value })}
                  />
                )}
              </Field>
              {leftBehind ? (
                <p role="status" className="text-sm text-warning-foreground">
                  <T>Saved secrets stay with the old address. Enter them again for the new one.</T>
                </p>
              ) : null}
            </>
          ) : (
            <>
              <Field
                label={<T context="noun, the command line that starts an MCP server">Command</T>}
                problem={problem?.field === "command" ? problem : undefined}
              >
                {(control) => (
                  <Input
                    {...control}
                    font="mono"
                    value={draft.command}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="npx"
                    onChange={(event) => update({ command: event.target.value })}
                  />
                )}
              </Field>
              <div className="grid gap-1">
                <ArgumentRows rows={draft.args} onChange={(args) => update({ args })} />
                <Hint>
                  {mode.kind === "import" ? (
                    <span className="text-warning-foreground">
                      <T>
                        The command and its arguments stay readable in settings. Check that no key
                        or token is left in them.
                      </T>
                    </span>
                  ) : (
                    <T>
                      Arguments stay readable in settings, so don't put a key or token in them. Use
                      an environment variable below.
                    </T>
                  )}
                </Hint>
              </div>
              {leftBehind ? (
                <p role="status" className="text-sm text-warning-foreground">
                  <T>
                    Values from the agent's config stay with its own command. Enter them again for
                    the new one.
                  </T>
                </p>
              ) : null}
            </>
          )}
          <VariableRows
            draft={draft}
            savedPlaceholder={
              mode.kind === "import"
                ? gt("Copied when you add it")
                : gt("Saved. Type to replace it.")
            }
            problem={problem}
            onChange={updateVariable}
            onReplace={(variables) => update({ variables })}
          />
          {!http && mode.kind !== "import" && startup.supported ? (
            <div className="grid gap-1.5">
              <Label className="justify-between">
                <T>Start with every session</T>
                <Switch
                  checked={startup.always || draft.eager}
                  disabled={saving || startup.disabled}
                  onCheckedChange={(eager) => update({ eager })}
                />
              </Label>
              <Hint>
                {startup.lockedReason ?? (
                  <T>
                    Claude otherwise starts it when it first uses one of its tools. Other agents
                    always start it with the session. Turn this on for a server that watches files
                    or opens a port.
                  </T>
                )}
              </Hint>
            </div>
          ) : null}
          {http && (signIn.unavailableReason === undefined || draft.savedOAuth !== undefined) ? (
            <OAuthFields
              draft={draft}
              problem={problem}
              onChange={(patch) => update({ oauth: { ...draft.oauth, ...patch } })}
            />
          ) : null}
          {alert === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {alert}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={saving || conflict !== undefined || disabledReason !== undefined}
          aria-busy={saving}
        >
          {mode.kind === "edit" ? <T>Save</T> : <T>Add server</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The client that signs in to a server with OAuth: one registered by itself, or the user's own. */
function OAuthFields({
  draft,
  problem,
  onChange,
}: {
  readonly draft: McpServerDraft;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (patch: Partial<McpOAuthDraft>) => void;
}) {
  const gt = useGT();
  const titleId = useId();
  const { oauth } = draft;
  const problemOf = (field: McpServerDraftProblem["field"]) =>
    problem?.field === field ? problem : undefined;
  return (
    <div role="group" aria-labelledby={titleId} className="grid gap-3">
      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label id={titleId} render={<span />}>
            <T>OAuth client</T>
          </Label>
          <ToggleGroup
            aria-labelledby={titleId}
            value={[oauth.manual ? "manual" : "automatic"]}
            onValueChange={(values) => {
              if (values[0] !== undefined) onChange({ manual: values[0] === "manual" });
            }}
          >
            <ToggleGroupItem value="automatic">
              <T context="how an OAuth client is registered">Automatic</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="manual">
              <T context="how an OAuth client is registered">Your own</T>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <Hint>
          {hasMcpVariable(draft.url)
            ? gt("To use a sign-in, write the URL without variables.")
            : oauth.manual
              ? gt(
                  "For services that make you register an app first, such as Google. Register a desktop app, so it can return to {address} on any port.",
                  { address: "http://127.0.0.1" },
                )
              : gt(
                  "If the server signs in with OAuth, {appName} registers itself. Choose Your own only when the service gave you a client ID.",
                  { appName: APP_BASE_NAME },
                )}
        </Hint>
      </div>
      {oauth.manual ? (
        <>
          <Field label={<T>Client ID</T>} problem={problemOf("clientId")}>
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={oauth.clientId}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => onChange({ clientId: event.target.value })}
              />
            )}
          </Field>
          <Field label={<T>Client secret</T>} problem={problemOf("clientSecret")}>
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                type="password"
                value={oauth.clientSecret}
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  keepsSavedClientSecret(draft)
                    ? gt("Saved. Type to replace it.")
                    : problemOf("clientSecret") === undefined
                      ? gt("Only if the client has one")
                      : undefined
                }
                onChange={(event) => onChange({ clientSecret: event.target.value })}
              />
            )}
          </Field>
          <Field
            label={<T>Issuer (optional)</T>}
            problem={problemOf("issuer")}
            hint={<T>The address of the service that signs you in, when it is not the server's.</T>}
          >
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={oauth.issuer}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                onChange={(event) => onChange({ issuer: event.target.value })}
              />
            )}
          </Field>
          <Field
            label={<T>Token endpoint (optional)</T>}
            problem={problemOf("tokenEndpoint")}
            hint={<T>Only when it is on another site than the issuer.</T>}
          >
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={oauth.tokenEndpoint}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                onChange={(event) => onChange({ tokenEndpoint: event.target.value })}
              />
            )}
          </Field>
        </>
      ) : null}
    </div>
  );
}

/** What a copy of an agent's server leaves out or could change. */
function ImportNotes({ server }: { readonly server: AgentMcpServer }) {
  const gt = useGT();
  const { dropped, keysToSet = [], referencesToCheck = [] } = server;
  if (dropped.length + keysToSet.length + referencesToCheck.length === 0) return null;
  return (
    <div role="note" className="grid gap-3 rounded-lg border bg-muted/25 px-3 py-2.5">
      {keysToSet.length === 0 ? null : (
        <ImportNote names={keysToSet}>
          {gt(
            "Keys written in its command, arguments or URL are not copied, because settings keep those readable. Set these environment variables where {appName} runs:",
            { appName: APP_BASE_NAME },
          )}
        </ImportNote>
      )}
      {referencesToCheck.length === 0 ? null : (
        <ImportNote names={referencesToCheck}>
          {gt("{appName} may fill these in differently than the agent does. Check them:", {
            appName: APP_BASE_NAME,
          })}
        </ImportNote>
      )}
      {dropped.length === 0 ? null : (
        <ImportNote names={dropped}>
          {gt("{appName} has no place for these settings, so they are not copied:", {
            appName: APP_BASE_NAME,
          })}
        </ImportNote>
      )}
    </div>
  );
}

function ImportNote({
  names,
  children,
}: {
  readonly names: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-1 text-xs text-muted-foreground">
      <p>{children}</p>
      <ul className="flex flex-wrap gap-x-3 gap-y-0.5">
        {names.map((name) => (
          <li key={name} dir="ltr" className="font-mono break-all text-foreground">
            {name}
          </li>
        ))}
      </ul>
    </div>
  );
}

function VariableRows({
  draft,
  savedPlaceholder,
  problem,
  onChange,
  onReplace,
}: {
  readonly draft: McpServerDraft;
  /** Stands in for a value this client never sees. */
  readonly savedPlaceholder: string;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (id: number, patch: Partial<McpVariableDraft>) => void;
  readonly onReplace: (variables: ReadonlyArray<McpVariableDraft>) => void;
}) {
  const titleId = useId();
  const [addedId, setAddedId] = useState<number | null>(null);
  const http = draft.kind === "http";
  return (
    <div role="group" aria-labelledby={titleId} className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label id={titleId} render={<span />} className="grow basis-0">
          {http ? <T>Headers</T> : <T>Environment variables</T>}
        </Label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const added = newVariableDraft();
            setAddedId(added.id);
            onReplace([...draft.variables, added]);
          }}
        >
          <PlusIcon aria-hidden />
          {http ? <T>Add header</T> : <T>Add variable</T>}
        </Button>
      </div>
      {draft.variables.map((variable) => (
        <VariableRow
          key={variable.id}
          variable={variable}
          http={http}
          saved={keepsSavedValue(draft, variable)}
          savedPlaceholder={savedPlaceholder}
          added={variable.id === addedId}
          problem={
            problem?.field === "variable" && problem.id === variable.id ? problem : undefined
          }
          onChange={(patch) => onChange(variable.id, patch)}
          onRemove={() => onReplace(draft.variables.filter(({ id }) => id !== variable.id))}
        />
      ))}
      <Hint>
        <T>
          Write <code>{"${NAME}"}</code> to read a value from the environment's variables instead of
          saving it here.
        </T>
      </Hint>
    </div>
  );
}

function Field({
  label,
  problem,
  hint,
  children,
}: {
  readonly label: ReactNode;
  readonly problem: McpServerDraftProblem | undefined;
  readonly hint?: ReactNode;
  readonly children: (control: {
    readonly id: string;
    readonly "aria-invalid": boolean;
    readonly "aria-describedby": string | undefined;
  }) => ReactNode;
}) {
  const id = useId();
  const invalid = problem !== undefined;
  const describedBy = [invalid && `${id}-problem`, hint && `${id}-hint`].filter(Boolean).join(" ");
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({
        id,
        "aria-invalid": invalid,
        "aria-describedby": describedBy || undefined,
      })}
      {invalid ? <ProblemText id={`${id}-problem`} problem={problem} /> : null}
      {hint ? <Hint id={`${id}-hint`}>{hint}</Hint> : null}
    </div>
  );
}

function Hint({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {children}
    </p>
  );
}

function ProblemText({
  id,
  problem,
}: {
  readonly id: string;
  readonly problem: McpServerDraftProblem;
}) {
  const m = useMessages();
  return (
    <p id={id} role="alert" className="text-xs text-destructive-foreground">
      {m(draftProblemCopy(problem))}
    </p>
  );
}

function VariableRow({
  variable,
  http,
  saved,
  savedPlaceholder,
  added,
  problem,
  onChange,
  onRemove,
}: {
  readonly variable: McpVariableDraft;
  readonly http: boolean;
  /** The environment keeps its secret, which this client never sees. */
  readonly saved: boolean;
  readonly savedPlaceholder: string;
  readonly added: boolean;
  readonly problem: (McpServerDraftProblem & { field: "variable" }) | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const problemId = useId();
  const describedBy = problem === undefined ? undefined : problemId;
  const { name } = variable;
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <Input
          dir="ltr"
          size="sm"
          className="sm:w-44 sm:shrink-0"
          value={name}
          autoFocus={added}
          autoComplete="off"
          spellCheck={false}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
          placeholder={http ? "Authorization" : "API_KEY"}
          aria-label={http ? gt("Header name") : gt("Variable name")}
          aria-invalid={problem?.reason === "name" || problem?.reason === "duplicate"}
          aria-describedby={describedBy}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        <Input
          dir="ltr"
          size="sm"
          className="min-w-0 flex-1"
          type={saved || variable.sensitive ? "password" : "text"}
          value={variable.value}
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? savedPlaceholder : gt("Value")}
          aria-label={
            http ? gt("Value of header {name}", { name }) : gt("Value of {name}", { name })
          }
          aria-invalid={problem?.reason === "value"}
          aria-describedby={describedBy}
          onChange={(event) => onChange({ value: event.target.value })}
        />
        <Label className="shrink-0">
          <Checkbox
            checked={saved || variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saved}
            onCheckedChange={(checked) => onChange({ sensitive: checked })}
          />
          <T context="checkbox, the value is a secret">Secret</T>
        </Label>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          aria-label={
            http ? gt("Remove header {name}", { name }) : gt("Remove variable {name}", { name })
          }
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      {problem === undefined ? null : <ProblemText id={problemId} problem={problem} />}
    </div>
  );
}
