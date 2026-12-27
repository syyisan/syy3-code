import type { ProjectId, ResolvedMcpServer, ServerSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { readLoginShellVariables } from "../os-jank.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";

export interface ConfiguredMcpServer extends ResolvedMcpServer {
  /** The project whose own server this is; null for the environment's. */
  readonly projectId: ProjectId | null;
}

/** One scope's own servers, switched-off ones included, from secret-materialized settings. */
export const configuredMcpServers = (
  settings: ServerSettings,
  projectId: ProjectId | null,
): ReadonlyArray<ConfiguredMcpServer> =>
  Object.entries(
    projectId === null
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {}),
  )
    // A project's switch on an inherited server has no transport and is no server of its own.
    .flatMap(([name, { transport }]) =>
      transport === undefined ? [] : [{ name, transport, projectId }],
    )
    .toSorted((left, right) => left.name.localeCompare(right.name));

export const allConfiguredMcpServers = (
  settings: ServerSettings,
): ReadonlyArray<ConfiguredMcpServer> =>
  [null, ...(Object.keys(settings.projectSettingsOverrides) as Array<ProjectId>)].flatMap(
    (projectId) => configuredMcpServers(settings, projectId),
  );

/**
 * Each server as an agent's session gets it, `${NAME}` references filled in, in the same order;
 * undefined where a variable isn't set. T3's sign-ins are kept per expanded address.
 */
export const expandMcpServers = Effect.fn("expandMcpServers")(function* <
  Server extends ResolvedMcpServer,
>(servers: ReadonlyArray<Server>) {
  const names = environmentReferenceNames(servers);
  if (names.length === 0) return servers;
  const environment = yield* HostProcess.Environment;
  const shell: Partial<Record<string, string>> = yield* readLoginShellVariables(
    names.filter((name) => environment[name] === undefined),
  );
  return servers.map((server): Server | undefined => {
    const [expanded] = expandEnvironmentReferences(
      [server],
      (name) => environment[name] ?? shell[name],
    ).servers;
    return expanded && { ...server, transport: expanded.transport };
  });
});

export const mcpServerUrl = (server: ResolvedMcpServer | undefined) =>
  server?.transport.type === "http" ? server.transport.url : undefined;
