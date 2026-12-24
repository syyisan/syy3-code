import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  AuthOrchestrationOperateScope,
  type AgentToolsList,
  type ScopedThreadRef,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import { T, msg, useGT } from "gt-react";
import { WrenchIcon } from "lucide-react";
import { useState } from "react";
import { m } from "~/i18n/messages";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { openThreadToolsDialog, threadToolsDialog } from "./threadToolsDialogState";

type ToolKind = keyof ThreadToolOverrides;
type ToolSwitch = "inherit" | "on" | "off";

/** Hidden where the environment's server has no thread tools. */
export function ThreadToolsButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
    (config) => config?.environment.capabilities.agentTools === true,
  );
  if (!supported) return null;
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={gt("Thread tools")}
      title={gt("Thread tools")}
      onClick={() => openThreadToolsDialog(threadRef)}
    >
      <WrenchIcon aria-hidden />
    </Button>
  );
}

export function ThreadToolsDialogHost() {
  const request = useAtomValue(threadToolsDialog.atom);
  if (request === null) return null;
  const close = () => threadToolsDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadToolsDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function ThreadToolsDialog({
  threadRef,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // The answer depends on the thread's provider, which another tab or device can change.
  const instanceId = useQuietThreadShell(threadRef)?.modelSelection.instanceId;
  const configuration = useEnvironmentQuery(
    revisionedQuery(
      serverEnvironment.toolsList({ environmentId, input: { threadId } }),
      null,
      instanceId === undefined ? {} : { detail: instanceId },
    ),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Thread tools</T>
          </DialogTitle>
          <DialogDescription>
            <T>Changes apply to the next turn.</T>
          </DialogDescription>
        </DialogHeader>
        {configuration.error ? (
          <p role="alert" className="px-6 pb-3 text-sm text-destructive">
            {configuration.error}
          </p>
        ) : null}
        {configuration.data === null ? (
          configuration.error === null ? (
            <DialogPanel>
              <p role="status" className="text-sm text-muted-foreground">
                <T>Loading tools…</T>
              </p>
            </DialogPanel>
          ) : null
        ) : (
          <ThreadToolRows threadRef={threadRef} mayOperate={mayOperate} data={configuration.data} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ThreadToolRows({
  threadRef,
  mayOperate,
  data,
}: {
  threadRef: ScopedThreadRef;
  mayOperate: boolean;
  data: AgentToolsList;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const [saving, setSaving] = useState(false);
  // The last save and what it replaced, until the shell stream shows a change.
  const [sent, setSent] = useState<{
    readonly from: ThreadToolOverrides | undefined;
    readonly to: ThreadToolOverrides;
  } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const setOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  const groups = [
    {
      kind: "mcpServers",
      label: gt("MCP servers"),
      rows: data.mcpServers,
      unsupported:
        data.provider?.mcpServers === false
          ? gt("This thread's agent can't use these MCP servers.")
          : null,
    },
    {
      kind: "skills",
      label: gt("Skills"),
      rows: data.skills,
      unsupported:
        data.provider?.skills === false ? gt("This thread's agent can't turn skills off.") : null,
    },
  ] as const;
  // A save replaces every switch, so one built on the shell before it catches up would undo the last.
  const awaitingShell = sent !== null && threadToolOverridesEqual(shell?.toolOverrides, sent.from);
  if (sent !== null && !awaitingShell) setSent(null);
  const overrides = awaitingShell ? sent.to : shell?.toolOverrides;
  function setTool(kind: ToolKind, name: string, value: ToolSwitch) {
    const matches = (key: string) =>
      kind === "skills" ? key.toLowerCase() === name.toLowerCase() : key === name;
    const switches = Object.fromEntries(
      Object.entries(overrides?.[kind] ?? {}).filter(([key]) => !matches(key)),
    );
    if (value !== "inherit") switches[name] = value === "on";
    const toolOverrides = { ...overrides, [kind]: switches };
    if (threadToolOverridesEqual(overrides, toolOverrides)) return;
    setSaving(true);
    setSent({ from: overrides, to: toolOverrides });
    setProblem(null);
    return setOverrides({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, toolOverrides },
    })
      .then((result) => {
        if (result._tag !== "Failure") return;
        setSent(null);
        if (isAtomCommandInterrupted(result)) return;
        setProblem(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")));
      })
      .finally(() => setSaving(false));
  }
  if (data.mcpServers.length + data.skills.length === 0) {
    return (
      <DialogPanel>
        <p className="text-sm text-muted-foreground">
          <T>No tools are available for this thread.</T>
        </p>
      </DialogPanel>
    );
  }
  return (
    <>
      {problem === null ? null : (
        <p role="alert" className="px-6 pb-3 text-sm text-destructive">
          {problem}
        </p>
      )}
      <DialogPanel>
        {groups
          .filter(({ rows }) => rows.length > 0)
          .map(({ kind, label, rows, unsupported }) => (
            <fieldset key={kind} className="grid gap-2">
              <legend className="mb-1 text-sm font-medium">{label}</legend>
              {unsupported === null ? null : (
                <p className="text-xs text-muted-foreground">{unsupported}</p>
              )}
              {rows.map(({ name, settingsEnabled }) => {
                const entry = Object.entries(overrides?.[kind] ?? {}).find(([key]) =>
                  kind === "skills" ? key.toLowerCase() === name.toLowerCase() : key === name,
                );
                const selected: ToolSwitch =
                  entry === undefined ? "inherit" : entry[1] ? "on" : "off";
                const defaults = settingsEnabled ? gt("On") : gt("Off");
                const items = [
                  {
                    value: "inherit" as const,
                    label: gt("Default ({state})", { state: defaults }),
                  },
                  { value: "on" as const, label: gt("On") },
                  { value: "off" as const, label: gt("Off") },
                ];
                return (
                  <div className="flex items-center justify-between gap-3" key={name}>
                    <span className="min-w-0 flex-1 text-sm wrap-anywhere">{name}</span>
                    <Select<ToolSwitch>
                      items={items}
                      value={selected}
                      disabled={
                        !mayOperate ||
                        shell === null ||
                        saving ||
                        awaitingShell ||
                        unsupported !== null
                      }
                      onValueChange={(value) => {
                        if (value !== null) void setTool(kind, name, value);
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-auto shrink-0"
                        aria-label={gt("Setting for {name}", { name })}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {items.map(({ value, label }) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                );
              })}
            </fieldset>
          ))}
      </DialogPanel>
    </>
  );
}
