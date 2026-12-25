import type { EnvironmentPluginView } from "@t3tools/client-runtime/state/plugins";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react";
import { type CSSProperties, useEffect, useEffectEvent, useState } from "react";

import {
  useEnvironmentConnected,
  useEnvironmentLabel,
  useEnvironments,
} from "../state/environments";
import {
  isActivePlugin,
  pluginEnvironment,
  useEnvironmentPlugins,
  usePluginEnvironmentId,
} from "../state/plugins";
import { useAtomCommand } from "../state/use-atom-command";
import { closePluginManager, usePluginManagerStore } from "./m3PluginManagerStore";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

const M3_PLUGIN_BRIDGE_VERSION = 1 as const;

interface BridgeCommandMessage {
  readonly version: typeof M3_PLUGIN_BRIDGE_VERSION;
  readonly type: "m3:command";
  readonly id: string;
  readonly pluginId: string;
  readonly command:
    | "plugin:ready"
    | "thread:create"
    | "prompt:inject"
    | "file:open"
    | "toast:show"
    | "plugins:list";
  readonly payload?: Record<string, unknown>;
}

const NO_PLUGINS: ReadonlyArray<EnvironmentPluginView> = [];

const VALID_COMMANDS = new Set([
  "plugin:ready",
  "thread:create",
  "prompt:inject",
  "file:open",
  "toast:show",
  "plugins:list",
]);

function isBridgeCommand(value: unknown): value is BridgeCommandMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.version === M3_PLUGIN_BRIDGE_VERSION &&
    rec.type === "m3:command" &&
    typeof rec.id === "string" &&
    typeof rec.pluginId === "string" &&
    typeof rec.command === "string" &&
    VALID_COMMANDS.has(rec.command)
  );
}

function buildBridgeEvent(eventName: string, payload: Record<string, unknown>) {
  return {
    version: M3_PLUGIN_BRIDGE_VERSION,
    type: "m3:event",
    event: eventName,
    payload,
    timestamp: new Date().toISOString(),
  };
}

interface ActiveSlots {
  readonly environmentId: EnvironmentId | null;
  readonly rightPanel: string | null;
  readonly sidebarTab: string | null;
  readonly modal: string | null;
}

const NO_ACTIVE_SLOTS: ActiveSlots = {
  environmentId: null,
  rightPanel: null,
  sidebarTab: null,
  modal: null,
};

function PluginFrame({
  plugin,
  frames,
  style,
}: {
  readonly plugin: EnvironmentPluginView;
  readonly frames: Map<HTMLIFrameElement, string>;
  readonly style: CSSProperties;
}) {
  const pluginId = plugin.manifest.id;
  return (
    <iframe
      ref={(frame) => {
        if (frame === null) return;
        frames.set(frame, pluginId);
        return () => void frames.delete(frame);
      }}
      title={plugin.manifest.name}
      src={plugin.frameUrl ?? undefined}
      // Without allow-same-origin: in a browser the page shares the server's origin, and a plugin
      // there could use the user's session.
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      style={style}
    />
  );
}

/** Which environment's plugins these are, with a choice when there are several. */
function PluginEnvironmentPicker({
  environmentId,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const label = useEnvironmentLabel(environmentId);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, fontSize: 12 }}>
      <span style={{ opacity: 0.7 }}>
        <T>Environment</T>
      </span>
      {environments.length > 1 ? (
        <Select<EnvironmentId>
          value={environmentId}
          disabled={disabled}
          onValueChange={(next) => {
            if (next !== null) usePluginManagerStore.setState({ environmentId: next });
          }}
        >
          <SelectTrigger size="xs" className="w-auto" aria-label={gt("Environment")}>
            <SelectValue>{label}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {environments.map((environment) => (
              <SelectItem key={environment.environmentId} value={environment.environmentId}>
                {environment.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <strong>{label}</strong>
      )}
    </div>
  );
}

/**
 * Single-line integration seam for `apps/web/src/routes/_chat.tsx`.
 * Renders sandboxed `<iframe>` slots (`sidebar-tab`, `right-panel`, `thread-toolbar`, `modal`),
 * manages the versioned `postMessage` Event Bridge, and provides a self-contained Plugin Manager.
 */
export function M3PluginSlotHost() {
  const gt = useGT();
  const m = useMessages();
  const managerOpen = usePluginManagerStore((state) => state.managerOpen);
  const environmentId = usePluginEnvironmentId();
  const environmentLabel = useEnvironmentLabel(environmentId);
  const connected = useEnvironmentConnected(environmentId);
  const { data, error: listError, isDenied, refresh } = useEnvironmentPlugins(environmentId);
  const plugins = data?.plugins ?? NO_PLUGINS;
  const [slots, setSlots] = useState(NO_ACTIVE_SLOTS);
  // A plugin with the same id on another environment is a different plugin.
  const active = slots.environmentId === environmentId ? slots : NO_ACTIVE_SLOTS;
  const showSlots = (next: Partial<Omit<ActiveSlots, "environmentId">>) =>
    setSlots({ ...active, ...next, environmentId });
  const [installSource, setInstallSource] = useState("");
  const [installLink, setInstallLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const [actionError, setActionError] = useState<{
    readonly environmentId: EnvironmentId;
    readonly message: string;
  } | null>(null);
  const install = useAtomCommand(pluginEnvironment.install, { reportFailure: false });
  const toggle = useAtomCommand(pluginEnvironment.toggle, { reportFailure: false });
  const uninstall = useAtomCommand(pluginEnvironment.uninstall, { reportFailure: false });
  const reload = useAtomCommand(pluginEnvironment.reload, { reportFailure: false });

  const [frames] = useState(() => new Map<HTMLIFrameElement, string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the plugin entry points whether this host is there to open the manager
  useEffect(() => {
    usePluginManagerStore.setState({ hosted: true });
    return () => usePluginManagerStore.setState({ hosted: false, managerOpen: false });
  }, []);

  const refreshOnOpen = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plugins also change on disk, so opening the manager from any entry point reads them again
  useEffect(() => {
    if (managerOpen) refreshOnOpen();
  }, [managerOpen]);

  const broadcastEvent = (eventName: string, payload: Record<string, unknown>) => {
    const message = buildBridgeEvent(eventName, payload);
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      if (
        plugin.manifest.subscriptions.length > 0 &&
        !plugin.manifest.subscriptions.includes(eventName) &&
        !plugin.manifest.subscriptions.includes("*")
      ) {
        continue;
      }
      for (const [frame, pluginId] of frames) {
        if (pluginId === plugin.manifest.id) frame.contentWindow?.postMessage(message, "*");
      }
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window postMessage listener for sandboxed plugin iframes
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const pluginId = [...frames].find(([frame]) => frame.contentWindow === event.source)?.[1];
      if (pluginId === undefined || !isBridgeCommand(event.data)) return;
      const msg = event.data;
      const reply = (
        outcome:
          | { readonly ok: true; readonly result?: unknown }
          | { readonly ok: false; readonly error: string },
      ) => {
        const target = event.source as Window | null;
        target?.postMessage(
          {
            version: M3_PLUGIN_BRIDGE_VERSION,
            type: "m3:response",
            id: msg.id,
            ...outcome,
          },
          "*",
        );
      };

      switch (msg.command) {
        case "plugin:ready":
          reply({
            ok: true,
            result: {
              url: window.location.href,
              pathname: window.location.pathname,
            },
          });
          break;
        case "plugins:list":
          // The frame address is the credential of the plugin it shows.
          reply({ ok: true, result: plugins.map(({ frameUrl: _, ...plugin }) => plugin) });
          break;
        case "toast:show": {
          const title = typeof msg.payload?.title === "string" ? msg.payload.title : pluginId;
          const desc =
            typeof msg.payload?.description === "string" ? `: ${msg.payload.description}` : "";
          setStatusBanner(`${title}${desc}`);
          window.setTimeout(() => setStatusBanner(null), 4000);
          reply({ ok: true });
          break;
        }
        case "thread:create":
        case "prompt:inject":
        case "file:open":
          reply({
            ok: false,
            // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the plugin's code, not shown here
            error: `${msg.command} is not supported in this version of syy3code.`,
          });
          break;
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [frames, plugins]);

  const activePlugins = plugins.filter(isActivePlugin);
  const pluginsForSlot = (slot: string) =>
    activePlugins.filter((p) => p.manifest.slots.includes(slot));

  const toolbarPlugins = pluginsForSlot("thread-toolbar");
  const rightPanelPlugins = pluginsForSlot("right-panel");
  const sidebarTabPlugins = pluginsForSlot("sidebar-tab");
  const modalPlugins = pluginsForSlot("modal");

  const activeRightPlugin = rightPanelPlugins.find((p) => p.manifest.id === active.rightPanel);
  const activeTabPlugin = sidebarTabPlugins.find((p) => p.manifest.id === active.sidebarTab);
  const activeModalPlugin = modalPlugins.find((p) => p.manifest.id === active.modal);

  const runAction = async (
    environment: EnvironmentId,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    const result = await action();
    if (result._tag === "Failure") {
      setActionError({
        environmentId: environment,
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("The environment request failed."),
      });
    }
    refresh();
    setBusy(false);
    return result._tag === "Success";
  };

  const handleInstall = async () => {
    const source = installSource.trim();
    if (!source || environmentId === null) return;
    const installed = await runAction(environmentId, () =>
      install({ environmentId, input: { source, link: installLink } }),
    );
    if (!installed) return;
    setInstallSource("");
    broadcastEvent("plugins:reloaded", { source });
  };

  const handleToggle = async (pluginId: string, enabled: boolean) => {
    if (environmentId === null) return;
    await runAction(environmentId, () => toggle({ environmentId, input: { pluginId, enabled } }));
  };

  const handleUninstall = async (pluginId: string) => {
    if (environmentId === null) return;
    await runAction(environmentId, () => uninstall({ environmentId, input: { pluginId } }));
  };

  const handleReload = async () => {
    if (environmentId === null) return;
    if (!(await runAction(environmentId, () => reload({ environmentId, input: null })))) return;
    setStatusBanner(gt("Plugins reloaded"));
    window.setTimeout(() => setStatusBanner(null), 2500);
  };

  const notice =
    environmentId === null || !connected
      ? gt("The environment is not connected.")
      : isDenied
        ? gt("This device does not have permission to manage plugins in this environment.")
        : ((actionError?.environmentId === environmentId ? actionError.message : null) ??
          listError ??
          (plugins.some((plugin) => plugin.needsServerUpdate)
            ? gt("Update this environment's server to open its plugins.")
            : null));
  const canManage = environmentId !== null && connected && !isDenied;

  return (
    <>
      {statusBanner ? (
        <div
          role="status"
          style={{
            position: "fixed",
            bottom: 52,
            right: 16,
            zIndex: 70,
            // It can lie over the composer's send and stop button.
            pointerEvents: "none",
            maxWidth: 360,
            padding: "8px 12px",
            borderRadius: 8,
            fontSize: 12,
            background: "var(--popover, #18181b)",
            color: "var(--popover-foreground, #fafafa)",
            border: "1px solid var(--border, #27272a)",
            boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
          }}
        >
          {statusBanner}
        </div>
      ) : null}

      {toolbarPlugins.length > 0 ? (
        <div
          style={{
            position: "fixed",
            top: 8,
            right: 140,
            zIndex: 45,
            display: "flex",
            gap: 6,
            alignItems: "center",
          }}
        >
          {toolbarPlugins.map((plugin) => (
            <PluginFrame
              key={plugin.manifest.id}
              plugin={plugin}
              frames={frames}
              style={{
                height: 32,
                width: 180,
                border: "1px solid var(--border, #27272a)",
                borderRadius: 6,
                background: "transparent",
              }}
            />
          ))}
        </div>
      ) : null}

      {activeRightPlugin ? (
        <aside
          aria-label={activeRightPlugin.manifest.name}
          style={{
            position: "fixed",
            top: 0,
            right: 0,
            bottom: 0,
            width: 420,
            maxWidth: "90vw",
            zIndex: 55,
            display: "flex",
            flexDirection: "column",
            background: "var(--background, #09090b)",
            borderLeft: "1px solid var(--border, #27272a)",
            boxShadow: "-8px 0 32px rgba(0,0,0,0.35)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "8px 12px",
              borderBottom: "1px solid var(--border, #27272a)",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            <span>
              {activeRightPlugin.manifest.name} (v{activeRightPlugin.manifest.version})
              {environmentLabel ? ` · ${environmentLabel}` : ""}
            </span>
            <button
              type="button"
              onClick={() => showSlots({ rightPanel: null })}
              style={{ cursor: "pointer", padding: "2px 6px", fontSize: 12 }}
            >
              ✕
            </button>
          </div>
          <PluginFrame
            plugin={activeRightPlugin}
            frames={frames}
            style={{ flex: 1, width: "100%", border: 0 }}
          />
        </aside>
      ) : null}

      {activeTabPlugin ? (
        <div
          aria-label={activeTabPlugin.manifest.name}
          style={{
            position: "fixed",
            inset: 24,
            zIndex: 60,
            display: "flex",
            flexDirection: "column",
            borderRadius: 12,
            overflow: "hidden",
            background: "var(--background, #09090b)",
            border: "1px solid var(--border, #27272a)",
            boxShadow: "0 16px 48px rgba(0,0,0,0.5)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "10px 14px",
              borderBottom: "1px solid var(--border, #27272a)",
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            <span>
              {activeTabPlugin.manifest.name}
              {environmentLabel ? ` · ${environmentLabel}` : ""}
            </span>
            <button
              type="button"
              onClick={() => showSlots({ sidebarTab: null })}
              style={{ cursor: "pointer", padding: "2px 8px", fontSize: 12 }}
            >
              ✕
            </button>
          </div>
          <PluginFrame
            plugin={activeTabPlugin}
            frames={frames}
            style={{ flex: 1, width: "100%", border: 0 }}
          />
        </div>
      ) : null}

      {activeModalPlugin ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 65,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(0,0,0,0.55)",
          }}
          onClick={() => showSlots({ modal: null })}
        >
          <div
            style={{
              width: 640,
              maxWidth: "92vw",
              height: 480,
              maxHeight: "85vh",
              display: "flex",
              flexDirection: "column",
              borderRadius: 12,
              overflow: "hidden",
              background: "var(--background, #09090b)",
              border: "1px solid var(--border, #27272a)",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 14px",
                borderBottom: "1px solid var(--border, #27272a)",
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              <span>
                {activeModalPlugin.manifest.name}
                {environmentLabel ? ` · ${environmentLabel}` : ""}
              </span>
              <button
                type="button"
                onClick={() => showSlots({ modal: null })}
                style={{ cursor: "pointer", padding: "2px 8px", fontSize: 12 }}
              >
                ✕
              </button>
            </div>
            <PluginFrame
              plugin={activeModalPlugin}
              frames={frames}
              style={{ flex: 1, width: "100%", border: 0 }}
            />
          </div>
        </div>
      ) : null}

      {managerOpen ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 68,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(0,0,0,0.55)",
          }}
          onClick={() => closePluginManager()}
        >
          <div
            style={{
              width: 640,
              maxWidth: "92vw",
              maxHeight: "82vh",
              overflow: "auto",
              borderRadius: 12,
              padding: 18,
              background: "var(--background, #09090b)",
              color: "var(--foreground, #fafafa)",
              border: "1px solid var(--border, #27272a)",
              boxShadow: "0 16px 48px rgba(0,0,0,0.55)",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>
                  <T>Plugins</T>
                </h2>
                {data ? (
                  <p style={{ fontSize: 11, opacity: 0.7, margin: "2px 0 0" }}>
                    <T>
                      User-space plugins loaded from{" "}
                      <code>
                        <Var>{data.pluginsDir}</Var>
                      </code>
                    </T>
                  </p>
                ) : null}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  disabled={busy || !canManage}
                  onClick={() => void handleReload()}
                  style={{
                    fontSize: 12,
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border, #27272a)",
                    cursor: "pointer",
                  }}
                >
                  <T>Reload</T>
                </button>
                <button
                  type="button"
                  onClick={() => closePluginManager()}
                  style={{ fontSize: 12, padding: "4px 8px", borderRadius: 6, cursor: "pointer" }}
                >
                  ✕
                </button>
              </div>
            </div>

            {environmentId !== null ? (
              <PluginEnvironmentPicker environmentId={environmentId} disabled={busy} />
            ) : null}
            {notice ? (
              <p role="alert" style={{ fontSize: 12, color: "#f87171", margin: "10px 0 0" }}>
                {notice}
              </p>
            ) : null}

            <div style={{ display: "flex", gap: 8, marginTop: 14, alignItems: "center" }}>
              <input
                value={installSource}
                onChange={(event) => setInstallSource(event.target.value)}
                placeholder={gt("Local path, git URL, or github:owner/repo")}
                disabled={busy || !canManage}
                style={{
                  flex: 1,
                  fontSize: 12,
                  padding: "6px 10px",
                  borderRadius: 6,
                  border: "1px solid var(--border, #27272a)",
                  background: "transparent",
                }}
              />
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={installLink}
                  onChange={(event) => setInstallLink(event.target.checked)}
                />
                <T>Symlink</T>
              </label>
              <button
                type="button"
                disabled={busy || !canManage || installSource.trim().length === 0}
                onClick={() => void handleInstall()}
                style={{
                  fontSize: 12,
                  padding: "6px 12px",
                  borderRadius: 6,
                  border: "1px solid var(--border, #27272a)",
                  cursor: "pointer",
                }}
              >
                <T>Install</T>
              </button>
            </div>

            <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 8 }}>
              {data === null ? null : plugins.length === 0 ? (
                <p style={{ fontSize: 12, opacity: 0.7, textAlign: "center", padding: "24px 0" }}>
                  <T>
                    Drop a folder with <code>plugin.json</code> into{" "}
                    <code>
                      <Var>{data.pluginsDir}</Var>
                    </code>{" "}
                    or install one above.
                  </T>
                </p>
              ) : (
                plugins.map((plugin) => (
                  <div
                    key={plugin.manifest.id}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      border: "1px solid var(--border, #27272a)",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 12,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>
                        {plugin.manifest.name}{" "}
                        <span style={{ fontSize: 11, opacity: 0.65 }}>
                          v{plugin.manifest.version} · {plugin.manifest.runtime.type}
                          {plugin.sidecarPort ? ` :${plugin.sidecarPort}` : ""}
                        </span>
                      </div>
                      {plugin.manifest.description ? (
                        <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2 }}>
                          {plugin.manifest.description}
                        </div>
                      ) : null}
                      {plugin.errorMessage ? (
                        <div style={{ fontSize: 11, color: "#f87171", marginTop: 2 }}>
                          {plugin.errorMessage}
                        </div>
                      ) : null}
                      <div style={{ fontSize: 10, opacity: 0.6, marginTop: 3 }}>
                        <T>
                          Slots: <Var>{plugin.manifest.slots.join(", ")}</Var>
                        </T>
                        {plugin.manifest.subscriptions.length > 0 ? (
                          <>
                            {" · "}
                            <T>
                              Events: <Var>{plugin.manifest.subscriptions.join(", ")}</Var>
                            </T>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      {isActivePlugin(plugin) && plugin.manifest.slots.includes("right-panel") ? (
                        <button
                          type="button"
                          onClick={() => {
                            showSlots({ rightPanel: plugin.manifest.id });
                            closePluginManager();
                          }}
                          style={{
                            fontSize: 11,
                            padding: "4px 8px",
                            borderRadius: 6,
                            border: "1px solid var(--border, #27272a)",
                            cursor: "pointer",
                          }}
                        >
                          <T>Panel</T>
                        </button>
                      ) : null}
                      {isActivePlugin(plugin) && plugin.manifest.slots.includes("sidebar-tab") ? (
                        <button
                          type="button"
                          onClick={() => {
                            showSlots({ sidebarTab: plugin.manifest.id });
                            closePluginManager();
                          }}
                          style={{
                            fontSize: 11,
                            padding: "4px 8px",
                            borderRadius: 6,
                            border: "1px solid var(--border, #27272a)",
                            cursor: "pointer",
                          }}
                        >
                          <T>Tab</T>
                        </button>
                      ) : null}
                      {isActivePlugin(plugin) && plugin.manifest.slots.includes("modal") ? (
                        <button
                          type="button"
                          onClick={() => {
                            showSlots({ modal: plugin.manifest.id });
                            closePluginManager();
                          }}
                          style={{
                            fontSize: 11,
                            padding: "4px 8px",
                            borderRadius: 6,
                            border: "1px solid var(--border, #27272a)",
                            cursor: "pointer",
                          }}
                        >
                          <T>Modal</T>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busy || !canManage}
                        onClick={() => void handleToggle(plugin.manifest.id, !plugin.enabled)}
                        style={{
                          fontSize: 11,
                          padding: "4px 8px",
                          borderRadius: 6,
                          border: "1px solid var(--border, #27272a)",
                          cursor: "pointer",
                        }}
                      >
                        {plugin.enabled ? gt("Disable") : gt("Enable")}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !canManage}
                        onClick={() => void handleUninstall(plugin.manifest.id)}
                        style={{
                          fontSize: 11,
                          padding: "4px 8px",
                          borderRadius: 6,
                          border: "1px solid var(--border, #27272a)",
                          cursor: "pointer",
                        }}
                      >
                        <T>Remove</T>
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
