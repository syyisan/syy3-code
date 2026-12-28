import {
  isManagedSettingPath,
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpServerName,
  type McpServerProjectOverride,
  type McpServerProjectOverrideWrite,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  sameMcpServerOrigin,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { unavailable } from "../../threadAccess.ts";
import type { McpServerWrite, McpValueWrite } from "./tools.ts";

type Entry = McpServerConfig | McpServerProjectOverride;
type Secret = Omit<McpServerVariable, "name">;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const serversIn = (
  settings: ServerSettings,
  projectId: ProjectId | undefined,
): Readonly<Record<string, Entry>> =>
  projectId === undefined
    ? settings.mcpServers
    : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});

const entryNamed = <A>(servers: Readonly<Record<string, A>>, name: string) =>
  Object.hasOwn(servers, name) ? servers[name] : undefined;

const isStored = (secret: Omit<Secret, "storedAs">) =>
  secret.sensitive && (secret.value !== "" || secret.valueRedacted === true);

const shown = (secret: Omit<Secret, "storedAs">) =>
  secret.sensitive ? { stored: isStored(secret) } : secret.value;

const shownVariables = (variables: ReadonlyArray<McpServerVariable>) =>
  Object.fromEntries(variables.map((variable) => [variable.name, shown(variable)]));

/** MCP servers as agents see them: a secret only as `{ stored }`. */
export function mcpServersView(settings: ServerSettings, projectId: ProjectId | undefined) {
  return {
    servers: Object.fromEntries(
      Object.entries(serversIn(settings, projectId)).map(([name, { enabled, transport }]) => {
        if (transport === undefined) return [name, { enabled }];
        if (transport.type === "stdio") {
          return [
            name,
            {
              enabled,
              command: transport.command,
              args: transport.args,
              ...(mcpServerStartsEagerly(settings, projectId, name) ? { eager: true } : {}),
              env: shownVariables(transport.env),
            },
          ];
        }
        const { oauth } = transport;
        return [
          name,
          {
            enabled,
            url: transport.url,
            headers: shownVariables(transport.headers),
            ...(oauth && {
              oauth: {
                clientId: oauth.clientId,
                ...(oauth.clientSecret && {
                  // Kept in the secret store whether or not the file marked it as one.
                  clientSecret: shown({ ...oauth.clientSecret, sensitive: true }),
                }),
                ...(oauth.issuer !== undefined && { issuer: oauth.issuer }),
                ...(oauth.tokenEndpoint !== undefined && { tokenEndpoint: oauth.tokenEndpoint }),
              },
            }),
          },
        ];
      }),
    ),
  };
}

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

export const readMcpServers = Effect.fn("EnvironmentToolkit.readMcpServers")(function* (
  projectId: ProjectId | undefined,
) {
  const settings = yield* Settings.ServerSettingsService;
  if (projectId !== undefined) yield* requireProject(projectId);
  return mcpServersView(yield* settings.getSettings.pipe(Effect.mapError(unavailable)), projectId);
});

/** Why the fields don't describe one server, if they don't. */
function fieldProblem(server: McpServerWrite): string | undefined {
  if ((server.command === undefined) === (server.url === undefined)) {
    return "Give either `command` or `url`.";
  }
  if (server.command !== undefined && (server.headers ?? server.oauth) !== undefined) {
    return "`headers` and `oauth` go with `url`.";
  }
  if (server.url !== undefined && (server.args ?? server.env ?? server.eager) !== undefined) {
    return "`args`, `env` and `eager` go with `command`.";
  }
  return undefined;
}

const MOVED =
  "A stored secret belongs to the command and arguments, or the site, it was entered for, and this changes that. Ask for it again with `request_secret`, or name an environment variable.";

/**
 * Why a `{ stored: true }` can't be kept. The settings write drops a header's secret when its
 * server moves, but would hand an environment variable's to any new command.
 */
function storedProblem(server: McpServerWrite, existing: Entry | undefined): string | undefined {
  const wants = (value: McpValueWrite | undefined) =>
    typeof value === "object" && "stored" in value;
  const kept = Object.entries(server.env ?? server.headers ?? {}).flatMap(([name, value]) =>
    wants(value) ? [name] : [],
  );
  const keepsClientSecret = wants(server.oauth?.clientSecret);
  if (kept.length === 0 && !keepsClientSecret) return undefined;
  const saved = existing?.transport;
  const variables = saved === undefined ? [] : saved.type === "stdio" ? saved.env : saved.headers;
  const missing = kept.find(
    (name) => !variables.some((variable) => variable.name === name && isStored(variable)),
  );
  if (saved === undefined || missing !== undefined) {
    return `No secret is stored for ${missing ?? "this server"}.`;
  }
  if (saved.type === "stdio") {
    return server.command === saved.command &&
      JSON.stringify(server.args ?? []) === JSON.stringify(saved.args)
      ? undefined
      : MOVED;
  }
  if (server.url === undefined || !sameMcpServerOrigin(saved.url, server.url)) return MOVED;
  if (!keepsClientSecret) return undefined;
  const secret = saved.oauth?.clientSecret;
  if (secret === undefined || !isStored({ ...secret, sensitive: true })) {
    return "No OAuth client secret is stored for this server.";
  }
  return saved.oauth?.clientId === server.oauth?.clientId &&
    saved.oauth?.issuer === server.oauth?.issuer &&
    saved.oauth?.tokenEndpoint === server.oauth?.tokenEndpoint
    ? undefined
    : "The stored client secret belongs to the saved `clientId`, `issuer` and `tokenEndpoint`. Keep them as they are, or ask for the secret again with `request_secret`.";
}

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerWrite,
  existing: Entry | undefined,
  callerProjectId: ProjectId | undefined,
) {
  const problem = fieldProblem(server) ?? storedProblem(server, existing);
  if (problem !== undefined) return yield* invalid(problem);
  const secretRequests = yield* SecretRequests.SecretRequests;
  const secretOf = (value: McpValueWrite): Effect.Effect<Secret, OrchestratorMcpFailure> => {
    if (typeof value === "string") return Effect.succeed({ value, sensitive: false });
    if ("stored" in value) {
      return Effect.succeed({ value: "", sensitive: true, valueRedacted: true });
    }
    if (callerProjectId === undefined) {
      return Effect.fail(
        invalid("A `secretRef` can only be used from the thread that asked for it."),
      );
    }
    return secretRequests.consume({ ref: value.secretRef, projectId: callerProjectId }).pipe(
      Effect.mapBoth({
        onFailure: (error) => invalid(error.message),
        onSuccess: (secret) => ({ value: (value.prefix ?? "") + secret, sensitive: true }),
      }),
    );
  };
  const variables = yield* Effect.forEach(
    Object.entries(server.env ?? server.headers ?? {}),
    ([name, value]) => Effect.map(secretOf(value), (secret) => ({ name, ...secret })),
  );
  const enabled = server.enabled ?? true;
  if (server.command !== undefined) {
    return {
      enabled,
      transport: {
        type: "stdio",
        command: server.command,
        args: server.args ?? [],
        env: variables,
      },
    } satisfies McpServerConfigWrite;
  }
  const { clientSecret, ...client } = server.oauth ?? {};
  const oauth = server.oauth && {
    ...client,
    clientId: server.oauth.clientId,
    ...(clientSecret !== undefined && { clientSecret: yield* secretOf(clientSecret) }),
  };
  return {
    enabled,
    transport: {
      type: "http",
      url: server.url!,
      headers: variables,
      // Left out, the save would keep the old client.
      oauth: oauth ?? null,
    },
  } satisfies McpServerConfigWrite;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerWrite,
  existing: Entry | undefined,
  inherited: Entry | undefined,
  callerProjectId: ProjectId | undefined,
) {
  const { enabled, ...definition } = server;
  if (Object.keys(definition).length > 0) {
    const config = yield* mcpServerConfig(server, existing, callerProjectId);
    return {
      ...config,
      ...(server.eager !== undefined && { eager: server.eager }),
    } satisfies McpServerProjectOverrideWrite;
  }
  if (existing?.transport !== undefined) {
    return yield* invalid(
      "This project has its own server by that name. Send its `command` or `url` with `enabled`.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: enabled ?? true } satisfies McpServerProjectOverrideWrite;
});

export const updateMcpServer = Effect.fn("EnvironmentToolkit.updateMcpServer")(function* (input: {
  readonly projectId: ProjectId | undefined;
  readonly name: McpServerName;
  readonly server: McpServerWrite | null;
  readonly callerProjectId: ProjectId | undefined;
}) {
  const { projectId, name, server, callerProjectId } = input;
  const settings = yield* Settings.ServerSettingsService;
  if (
    server?.eager !== undefined &&
    isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
  ) {
    return yield* invalid("A policy sets which servers start with every session.");
  }
  const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  const existing = entryNamed(serversIn(current, projectId), name);
  let patch: ServerSettingsPatch;
  if (projectId === undefined) {
    patch = {
      mcpServers: {
        [name]: server === null ? null : yield* mcpServerConfig(server, existing, callerProjectId),
      },
      ...(server?.eager !== undefined && { setMcpServerEager: { name, eager: server.eager } }),
    };
  } else {
    yield* requireProject(projectId);
    patch =
      server === null
        ? { removeProjectMcpServer: { projectId, name } }
        : {
            setProjectMcpServer: {
              projectId,
              name,
              server: yield* projectServerEntry(
                server,
                existing,
                entryNamed(current.mcpServers, name),
                callerProjectId,
              ),
            },
          };
  }
  // The checks above hold only for the server they read, and Settings can save meanwhile.
  const definition = (from: ServerSettings) =>
    JSON.stringify(entryNamed(mcpServersView(from, projectId).servers, name) ?? null);
  const checked = definition(current);
  let changed = false;
  const saved = yield* settings
    .updateSettings(patch, (latest) => !(changed = definition(latest) !== checked))
    .pipe(
      Effect.mapError((error) =>
        error.operation === "write-managed-setting" ? invalid(error.message) : unavailable(),
      ),
    );
  if (changed) {
    return yield* invalid("The server changed meanwhile. Read it again, then retry.");
  }
  return mcpServersView(saved, projectId);
});
