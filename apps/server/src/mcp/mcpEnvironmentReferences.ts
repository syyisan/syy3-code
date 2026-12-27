import type { McpServerOAuth, McpServerVariable, ResolvedMcpServer } from "@t3tools/contracts";

// `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's.
const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const serverValues = ({ transport }: ResolvedMcpServer): ReadonlyArray<string> =>
  transport.type === "stdio"
    ? [transport.command, ...transport.args, ...transport.env.map((v) => v.value)]
    : [
        transport.url,
        ...transport.headers.map((v) => v.value),
        transport.oauth?.clientId ?? "",
        transport.oauth?.clientSecret?.value ?? "",
      ];

/** The environment variables the servers name, each once. */
export function environmentReferenceNames(
  servers: ReadonlyArray<ResolvedMcpServer>,
): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

export interface ExpandedMcpServers {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Each server left out, with the variables that aren't set. */
  readonly missing: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Every value filled in, to keep out of what is shown or logged. */
  readonly values: ReadonlyArray<string>;
}

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, is left out: it would start without its credential.
 */
export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
): ExpandedMcpServers {
  const missing = new Map<string, ReadonlyArray<string>>();
  const values = new Set<string>();
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
        const variable = lookup(name);
        // As in a shell, a default also stands in for an empty variable.
        if (fallback !== undefined) {
          if (variable) values.add(variable);
          return variable || fallback;
        }
        if (variable === undefined) unset.add(name);
        else values.add(variable);
        return variable ?? "";
      });
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const oauth = ({ clientId, clientSecret, ...client }: McpServerOAuth): McpServerOAuth => ({
      ...client,
      clientId: expand(clientId),
      ...(clientSecret && {
        clientSecret: { ...clientSecret, value: expand(clientSecret.value) },
      }),
    });
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth && { oauth: oauth(server.transport.oauth) }),
          };
    if (unset.size > 0) {
      missing.set(server.name, [...unset]);
      return [];
    }
    return [{ ...server, transport, configured: server.configured ?? server.transport }];
  });
  return { servers: expanded, missing, values: [...values] };
}
