import { useAtomValue } from "@effect/atom-react";
import {
  configOf,
  inheritedMcpServers,
  mcpServerConfigs,
} from "@t3tools/client-runtime/tools-settings";
import type {
  EnvironmentId,
  McpServerConfig,
  ProjectId,
  ServerSettings,
  ToolActivityIcon,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { GlobeIcon, TerminalIcon } from "lucide-react";
import { createContext, type ReactNode, use, useState } from "react";

import { environmentQueryDataAtom } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** Data URLs by server name. */
type McpServerIconSources = ReadonlyMap<string, string>;
const NO_ICONS: McpServerIconSources = new Map();

/** What a project's agents get: the environment's servers under its switches, then its own. */
const serversFor = (settings: ServerSettings | null, projectId: ProjectId | null) =>
  settings === null || projectId === null
    ? mcpServerConfigs(settings, undefined)
    : {
        ...inheritedMcpServers(settings, projectId),
        ...mcpServerConfigs(settings, projectId),
      };
const mayHaveIcon = ({ enabled, transport }: McpServerConfig) =>
  enabled && transport.type === "http";

const NO_ICON = Atom.make((): string | undefined => undefined);

const scopeIconsAtom = Atom.family((key: string) => {
  const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId | null];
  return Atom.make((get): McpServerIconSources => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.mcpServerIcons !== true) return NO_ICONS;
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    // Reading the query asks the environment, which then contacts the servers.
    if (!Object.values(serversFor(settings, projectId)).some(mayHaveIcon)) return NO_ICONS;
    const query = serverEnvironment.mcpServerIcons({
      environmentId,
      input: projectId === null ? {} : { projectId },
    });
    const icons = get(environmentQueryDataAtom(query))?.icons;
    return icons === undefined ? NO_ICONS : new Map(Object.entries(icons));
  });
});

const serverIconAtom = Atom.family((key: string) => {
  const [environmentId, projectId, name] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId | null,
    string,
  ];
  return Atom.make((get): string | undefined => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const server = configOf(serversFor(settings, projectId), name);
    return server !== undefined && mayHaveIcon(server)
      ? get(scopeIconsAtom(JSON.stringify([environmentId, projectId]))).get(name)
      : undefined;
  });
});

/** The icons found so far for the servers a project gets, or the environment's. */
export const useMcpServerIcons = (environmentId: EnvironmentId, projectId?: ProjectId) =>
  useAtomValue(scopeIconsAtom(JSON.stringify([environmentId, projectId ?? null])));

const ThreadScopeCtx = createContext<{
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
} | null>(null);

/**
 * Lets a transcript's tool rows show their MCP server's icon. Without it, as on a guest's page or
 * in a linked environment's thread, rows ask for none.
 */
export function McpServerIconsProvider({
  environmentId,
  projectId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly children: ReactNode;
}) {
  return <ThreadScopeCtx value={{ environmentId, projectId }}>{children}</ThreadScopeCtx>;
}

/**
 * The icon of the configured MCP server a tool call came from. `sourceKey` is the call's
 * `toolSource.key`, such as `mcp:linear`: rows carry only their server's name.
 */
export function useMcpToolServerIcon(sourceKey: string | undefined): ToolActivityIcon | undefined {
  const scope = use(ThreadScopeCtx);
  const logoUrl = useAtomValue(
    scope !== null && sourceKey?.startsWith("mcp:")
      ? serverIconAtom(JSON.stringify([scope.environmentId, scope.projectId, sourceKey.slice(4)]))
      : NO_ICON,
  );
  return logoUrl === undefined ? undefined : { _tag: "themed-logo", logoUrl };
}

/** Always an `<img>`: an icon can be an SVG, which must never render as part of the page. */
export function McpServerIcon({
  src,
  command,
}: {
  readonly src: string | undefined;
  readonly command: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  if (src !== undefined && src !== failed) {
    return (
      <img
        src={src}
        alt=""
        decoding="async"
        className="size-4 shrink-0 rounded-xs object-contain"
        onError={() => setFailed(src)}
      />
    );
  }
  const Glyph = command ? TerminalIcon : GlobeIcon;
  return <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
}
