import {
  AuthOrchestrationOperateScope,
  type AgentToolsList,
  type ScopedThreadRef,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { WrenchIcon } from "lucide-react";
import { useState } from "react";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type ToolKind = keyof ThreadToolOverrides;
type ToolSwitch = "inherit" | "on" | "off";

export function ThreadToolsDialog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const [open, setOpen] = useState(false);
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const configuration = useEnvironmentQuery(
    open ? serverEnvironment.toolsList({ environmentId, input: { threadId } }) : null,
  );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        aria-label={gt("Thread tools")}
        title={gt("Thread tools")}
      >
        <WrenchIcon aria-hidden />
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Thread tools</T>
          </DialogTitle>
          <DialogDescription>
            <T>Changes apply to the next turn.</T>
          </DialogDescription>
        </DialogHeader>
        {configuration.error ? <p role="alert">{configuration.error}</p> : null}
        {configuration.data === null ? (
          configuration.error === null ? (
            <p role="status">
              <T>Loading tools…</T>
            </p>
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
  const setOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides);
  const groups = [
    { kind: "mcpServers", label: gt("MCP servers"), rows: data.mcpServers },
    { kind: "skills", label: gt("Skills"), rows: data.skills },
  ] as const;
  const overrides = shell?.toolOverrides;
  function setTool(kind: ToolKind, name: string, value: ToolSwitch) {
    const matches = (key: string) =>
      kind === "skills" ? key.toLowerCase() === name.toLowerCase() : key === name;
    const switches = Object.fromEntries(
      Object.entries(overrides?.[kind] ?? {}).filter(([key]) => !matches(key)),
    );
    if (value !== "inherit") switches[name] = value === "on";
    setSaving(true);
    return setOverrides({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, toolOverrides: { ...overrides, [kind]: switches } },
    }).finally(() => setSaving(false));
  }
  if (data.mcpServers.length + data.skills.length === 0) {
    return (
      <p>
        <T>No tools are available for this thread.</T>
      </p>
    );
  }
  return (
    <div className="grid max-h-[55vh] gap-4 overflow-auto">
      {groups
        .filter(({ rows }) => rows.length > 0)
        .map(({ kind, label, rows }) => (
          <fieldset key={kind} className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{label}</legend>
            {rows.map(({ name, settingsEnabled }) => {
              const entry = Object.entries(overrides?.[kind] ?? {}).find(([key]) =>
                kind === "skills" ? key.toLowerCase() === name.toLowerCase() : key === name,
              );
              const selected: ToolSwitch =
                entry === undefined ? "inherit" : entry[1] ? "on" : "off";
              const defaults = settingsEnabled ? gt("On") : gt("Off");
              const items = [
                { value: "inherit" as const, label: gt("Default ({state})", { state: defaults }) },
                { value: "on" as const, label: gt("On") },
                { value: "off" as const, label: gt("Off") },
              ];
              return (
                <div className="flex items-center justify-between gap-3" key={name}>
                  <span className="min-w-0 break-all">{name}</span>
                  <Select<ToolSwitch>
                    items={items}
                    value={selected}
                    disabled={!mayOperate || shell === null || saving}
                    onValueChange={(value) => {
                      if (value !== null) void setTool(kind, name, value);
                    }}
                  >
                    <SelectTrigger aria-label={gt("Setting for {name}", { name })}>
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
    </div>
  );
}
