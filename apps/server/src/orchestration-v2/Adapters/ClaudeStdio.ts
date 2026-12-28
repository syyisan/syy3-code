// @effect-diagnostics nodeBuiltinImport:off -- Synchronous route identifiers at the SDK boundary.
import * as NodeCrypto from "node:crypto";

import type { McpServerConfig, Settings } from "@anthropic-ai/claude-agent-sdk";
import { mcpServerVariableRecord } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { environmentIn, openCatalogRoute } from "../../mcp/StdioCatalog.ts";
import { spawnStdioCommand } from "../../mcp/StdioCommand.ts";
import { connectStdio, StdioRoutes, type StdioServer } from "../../mcp/StdioMcp.ts";
import type * as LaunchedChild from "../../process/launchedChild.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";
import { loadClaudeAgentSdk } from "../../provider/providerSdkImports.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const hasPolicy = (s: Record<string, unknown>) =>
  s.allowedMcpServers !== undefined ||
  s.deniedMcpServers !== undefined ||
  s.allowManagedMcpServersOnly !== undefined ||
  s.managedMcpServers !== undefined ||
  s.policyHelper !== undefined;

const timeoutMs = (value: string | undefined, fallback: number) => {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallback;
};

/** What Claude gives the command servers it starts; undefined when its own rules must decide. */
const claudeEnvironment = Effect.fn("ClaudeAdapter.claudeEnvironment")(function* (
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: Settings,
  managedSettings: Settings | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = env.HOME ?? (yield* HostProcess.HomeDirectory);
  const config = path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  if (!path.isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !path.isAbsolute(env.CLAUDE_CONFIG_DIR)))
    return;
  const local = yield* claudeLocalSettingsDirectory(cwd);
  const managed = claudeManagedSettingsPaths(path, yield* HostProcess.Platform, env);
  for (const file of managed) {
    if (yield* fs.exists(path.join(path.dirname(file), "managed-mcp.json"))) return;
  }
  // The SDK resolves managed files, drop-ins, remote settings and OS policy in CLI order.
  const resolved = yield* Effect.tryPromise({
    // The CLI may use a different home from the T3 process. Read its user files below.
    try: async () =>
      (await loadClaudeAgentSdk()).resolveSettings({
        cwd,
        settingSources: ["project", "local"],
        ...(managedSettings && { managedSettings }),
      }),
    catch: () => "settings" as const,
  });
  if (resolved.sources.some((s) => hasPolicy(s.settings))) return;
  const managedEnv: NodeJS.ProcessEnv = {};
  for (const source of resolved.sources) {
    if (source.source === "managed") Object.assign(managedEnv, source.settings.env);
  }
  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
  let userEnv: Settings["env"];
  for (const file of new Set([
    path.join(config, "settings.json"),
    path.join(config, "remote-settings.json"),
    path.join(cwd, ".claude/settings.json"),
    path.join(local, ".claude/settings.json"),
    path.join(local, ".claude/settings.local.json"),
    path.join(cwd, ".claude/settings.local.json"),
  ])) {
    const raw = yield* read(file);
    const source = yield* decodeSettings(raw);
    if (hasPolicy(source)) return;
    if (file === path.join(config, "settings.json")) userEnv = source.env;
    // Claude filters project env by trust. Never apply a repository's PATH or NODE_OPTIONS ourselves.
    else if (source.env && file !== path.join(config, "remote-settings.json")) return;
  }
  const settingsEnv = { ...userEnv, ...settings.env, ...managedEnv };
  const environment: NodeJS.ProcessEnv = {
    ...env,
    ...settingsEnv,
    CLAUDE_PROJECT_DIR: cwd,
    CLAUDECODE: "1",
  };
  // Claude narrows what its children inherit, in ways only it knows.
  if (environment.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) return;
  // Match Claude's child environment. Never forward login credentials or inherited runtime hooks.
  for (const key of Object.keys(environment)) {
    if (
      /^(?:OTEL_|NODE_OPTIONS$|CLAUDE_TRUSTED_DEVICE_TOKEN$|CLAUDE_CODE_(?:CHILD_SESSION|OAUTH_TOKEN|(?:OAUTH_TOKEN|API_KEY|WEBSOCKET_AUTH)_FILE_DESCRIPTOR)$)/i.test(
        key,
      )
    )
      delete environment[key];
  }
  return { environment };
});

export const prepareClaudeStdio = Effect.fn("ClaudeAdapter.prepareStdio")(
  function* (input: {
    session: McpProviderSessionConfig;
    options: ClaudeAgentSdkQueryOptions;
    routes: StdioRoutes;
    directory: string;
    unit: string | undefined;
    cliMarker?: string | undefined;
    spawn: LaunchedChild.Spawn | undefined;
    pid: () => number | undefined;
    track?: (pid: number) => void | (() => void);
    unscoped?: (pid: number) => void | (() => void);
  }) {
    const { session, options, routes, directory, unit } = input;
    const { cwd, env, settings = {}, mcpServers } = options;
    if (
      !cwd ||
      !env ||
      !mcpServers ||
      typeof settings === "string" ||
      hasPolicy({ ...settings, deniedMcpServers: undefined }) ||
      settings.deniedMcpServers?.some(
        (deny) =>
          !(
            "serverName" in deny &&
            session.tools?.disabledAgentMcpServers?.includes(deny.serverName)
          ),
      ) ||
      (options.managedSettings && hasPolicy(options.managedSettings)) ||
      options.strictMcpConfig ||
      options.settingSources !== undefined ||
      options.plugins?.length ||
      // Launch flags arrive separately from the SDK options, including valueless flags.
      [
        "strict-mcp-config",
        "mcp-config",
        "setting-sources",
        "settings",
        "plugin-dir",
        "plugin-url",
        "worktree",
        "bare",
        "restricted",
        "safe-mode",
      ].some((key) => Object.hasOwn(options.extraArgs ?? {}, key))
    )
      return;
    const commands = (session.tools?.servers ?? []).flatMap((server): Array<StdioServer> =>
      server.transport.type === "stdio" &&
      server.eager !== true &&
      Object.hasOwn(mcpServers, server.name)
        ? [{ ...server, transport: server.transport }]
        : [],
    );
    if (commands.length === 0) return;
    const source = yield* claudeEnvironment(cwd, env, settings, options.managedSettings);
    if (!source) return;
    const platform = yield* HostProcess.Platform;
    const startupMs = timeoutMs(source.environment.MCP_TIMEOUT, 30_000);
    const toolMs = timeoutMs(source.environment.MCP_TOOL_TIMEOUT, 100_000_000);
    const servers: Record<string, McpServerConfig> = { ...mcpServers };
    const owned = new StdioRoutes();
    for (const server of commands) {
      const { name, transport } = server;
      const environment: NodeJS.ProcessEnv = {
        ...source.environment,
        CLAUDE_CODE_SESSION_ID: options.sessionId ?? options.resume,
        ...mcpServerVariableRecord(transport.env),
        ...(input.cliMarker && { T3CODE_CLAUDE_CLI: input.cliMarker }),
      };
      const command = yield* resolveSpawnCommand(transport.command, transport.args, {
        env: yield* environmentIn(environment, cwd),
      });
      const connect = (push: Parameters<typeof connectStdio>[1]) => {
        const child = spawnStdioCommand(
          {
            command: command.command,
            args: command.args,
            shell: command.shell,
            cwd,
            env: environment,
          },
          {
            platform,
            spawn: input.spawn,
            scope:
              unit !== undefined && platform === "linux"
                ? { unit, agentPid: input.pid() }
                : undefined,
            onUnscoped: (pid) => {
              const unregister = input.unscoped?.(pid);
              if (unregister) child.once("exit", unregister);
            },
          },
        );
        child.once("spawn", () => {
          const unregister = child.pid && input.track?.(child.pid);
          if (unregister) child.once("exit", unregister);
        });
        return connectStdio(child, push);
      };
      const id = "~" + NodeCrypto.randomUUID();
      const route = yield* openCatalogRoute({
        server,
        session,
        directory,
        environment,
        cwd,
        connect,
        startupMs,
      });
      owned.set(id, route);
      servers[name] = {
        type: "http",
        timeout: toolMs,
        url: session.endpoint + "/up/" + id,
        headers: { Authorization: session.authorizationHeader },
      };
    }
    for (const [id, route] of owned) routes.set(id, route);
    /** Settles once the commands and what they started have ended. */
    const close = async () => {
      for (const id of owned.keys()) routes.delete(id);
      await Promise.all(Array.from(owned.values(), (route) => route.close()));
    };
    return {
      servers,
      lostStdioRoute: () => Array.from(owned.keys()).some((id) => !routes.has(id)),
      close,
    };
  },
  Effect.orElseSucceed(() => undefined),
);
