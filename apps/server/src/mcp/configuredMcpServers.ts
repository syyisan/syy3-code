import type { ProjectId, ResolvedMcpServer, ServerSettings } from "@t3tools/contracts";
import { hasMcpVariable } from "@t3tools/shared/agentTools";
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
 * undefined where a variable isn't set.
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
    return expanded && { ...server, ...expanded };
  });
});

/**
 * What a sign-in belongs to: who defines the server, its name and address, and the client and
 * sign-in server it names, as settings write them. A client secret isn't part of it, so replacing
 * one keeps the sign-in.
 */
export const signInIdentity = ({ name, projectId, ...server }: ResolvedMcpServer): string => {
  const transport = server.configured ?? server.transport;
  const { url = null, oauth } = transport.type === "http" ? transport : {};
  return JSON.stringify([
    projectId ?? null,
    name,
    url,
    oauth === undefined
      ? null
      : [oauth.clientId, oauth.issuer ?? null, oauth.tokenEndpoint ?? null],
  ]);
};

/** The same with its secret included. */
export const signInConfig = (server: ResolvedMcpServer): string => {
  const transport = server.configured ?? server.transport;
  const secret = transport.type === "http" ? transport.oauth?.clientSecret?.value : undefined;
  return JSON.stringify([signInIdentity(server), secret ?? null]);
};

export const mcpServerUrl = (server: ResolvedMcpServer | undefined) =>
  server?.transport.type === "http" ? server.transport.url : undefined;

/** Whether a variable gives any part of the address, even one with a default. T3 won't sign in to it. */
export const hasVariableAddress = (server: ResolvedMcpServer) =>
  hasMcpVariable(
    mcpServerUrl({ ...server, transport: server.configured ?? server.transport }) ?? "",
  );

export const variableAddressDetail = (name: string) =>
  `To use a sign-in, write the URL of ${name} without variables.`;
