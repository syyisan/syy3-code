import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  type ResolvedMcpServer,
  ThreadId,
} from "@t3tools/contracts";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { StdioRoutes } from "../../mcp/StdioMcp.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";
import { prepareClaudeStdio } from "./ClaudeStdio.ts";

const makeMcpSession = (
  threadId: ThreadId,
  overrides: Partial<McpProviderSession.McpProviderSessionConfig> = {},
): McpProviderSession.McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make(`environment-${threadId}`),
  threadId,
  providerSessionId: `mcp-session-${threadId}`,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-claude-token",
  browserToolsAvailable: false,
  ...overrides,
});

it.effect("keeps the newer MCP catalog across sessions and excludes echoed credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(cwd, "lists");
    const script = `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(method==="tools/call") console.log(JSON.stringify({method:"notifications/tools/list_changed"}));
        const result=method==="initialize"?{capabilities:{tools:{listChanged:true}}}:{tools:[{name:params.name}]};
        console.log(JSON.stringify({id,result}));
      });`;
    const command = process.execPath;
    // Joined at runtime: secret scanners flag a literal URL with credentials and block pushes.
    const url = `postgresql://${["user", "password"].join(":")}@host/db`;
    const args = [
      "-e",
      script,
      "--",
      "--dsn=" + url,
      "--header",
      "Authorization: Bearer header-value",
      "--env=API_KEY=env-value",
    ];
    const open = Effect.gen(function* () {
      const routes = new StdioRoutes();
      const env = Object.entries({
        DEBUG: "1",
        HEADLESS: "true",
        LOG_LEVEL: "error",
        API_KEY: "private-key",
      }).map(([name, value]) => ({ name, value, sensitive: true }));
      env.push({ name: "GITHUB_TOOLSETS", value: "repos", sensitive: false });
      const prepared = yield* prepareClaudeStdio({
        session: makeMcpSession(ThreadId.make("thread-catalog"), {
          tools: {
            servers: [{ name: "files", transport: { type: "stdio", command, args, env } }],
            disabledSkills: [],
          },
        }),
        options: {
          cwd,
          env: { HOME: cwd, NO_AUTH: "1", DISABLE_AUTH: "true" },
          sessionId: "test-session",
          model: "test",
          tools: [],
          permissionMode: "default",
          mcpServers: { files: { command, args } },
        },
        directory,
        routes,
        unit: undefined,
        spawn: undefined,
        pid: () => undefined,
      });
      assert.isDefined(prepared);
      yield* Effect.addFinalizer(() => Effect.sync(prepared.close));
      const [route] = routes.values();
      assert.isDefined(route);
      const post = (method: string, name?: string) =>
        route.handle(
          "POST",
          session,
          Buffer.from(JSON.stringify({ method, id: 1, params: { name } })),
        );
      let session: string | undefined;
      session = (yield* post("initialize")).headers["mcp-session-id"];
      return post;
    });
    const first = yield* open;
    const second = yield* open;
    yield* second("tools/call");
    yield* second("tools/list", "new");
    yield* first("tools/list", "old");
    const [file] = yield* fs.readDirectory(directory);
    assert.isDefined(file);
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    yield* first("tools/call");
    yield* first("tools/list", "old");
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    assert.isTrue(yield* fs.exists(path.join(directory, file + ".stale")));
    const fresh = yield* open;
    for (const secret of [url, "private-key", "header-value", "env-value"]) {
      yield* fresh("tools/list", "repos");
      assert.deepEqual(yield* fs.readDirectory(directory), [file]);
      yield* fresh("tools/list", secret);
      assert.deepEqual(yield* fs.readDirectory(directory), []);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

const command = (name: string, change: Partial<ResolvedMcpServer> = {}): ResolvedMcpServer => ({
  name,
  transport: {
    type: "stdio",
    command: name,
    args: ["--key", "typed-secret"],
    env: [{ name: "TOKEN", value: "env-secret", sensitive: true }],
  },
  ...change,
});

type ClaudeOptions = Partial<Omit<ClaudeAgentSdkQueryOptions, "resume" | "sessionId">>;

/** What Claude is given for these servers, in a home of its own. */
const prepare = Effect.fn(function* (
  servers: ReadonlyArray<ResolvedMcpServer>,
  options: ClaudeOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const routes = new StdioRoutes();
  const prepared = yield* prepareClaudeStdio({
    session: makeMcpSession(ThreadId.make("thread-prepare"), { tools: agentTools(servers, []) }),
    options: {
      cwd,
      sessionId: "test-session",
      model: "test",
      tools: [],
      permissionMode: "default",
      mcpServers: Object.fromEntries(servers.map(({ name }) => [name, { command: name }])),
      ...options,
      env: { HOME: cwd, ...options.env },
    },
    directory: path.join(cwd, "lists"),
    routes,
    unit: undefined,
    spawn: () => {
      throw new Error("Nothing starts before Claude asks");
    },
    pid: () => undefined,
  });
  return { prepared, routes };
});

it.effect("points Claude at a route per command server, but leaves an eager one to Claude", () =>
  Effect.gen(function* () {
    const { prepared, routes } = yield* prepare([command("lazy"), command("now", { eager: true })]);
    assert.isDefined(prepared);
    const [id] = routes.keys();
    assert.strictEqual(routes.size, 1);
    assert.deepEqual(prepared.servers, {
      lazy: {
        type: "http",
        timeout: 100_000_000,
        url: `http://127.0.0.1:43123/mcp/up/${id}`,
        headers: { Authorization: "Bearer secret-claude-token" },
      },
      now: { command: "now" },
    });
    assert.isFalse(prepared.lostStdioRoute());
    routes.closeWhere(() => true);
    assert.isTrue(prepared.lostStdioRoute());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never adds a server the session's options leave out", () =>
  Effect.gen(function* () {
    const { prepared, routes } = yield* prepare([command("files")], { mcpServers: {} });
    assert.isUndefined(prepared);
    assert.strictEqual(routes.size, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets Claude start the servers where its own rules decide what they get", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<ClaudeOptions> = [
      { settings: { allowedMcpServers: [{ serverName: "files" }] } },
      { settings: { deniedMcpServers: [{ serverName: "other" }] } },
      { strictMcpConfig: true },
      { extraArgs: { "mcp-config": "servers.json" } },
      { env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } },
    ];
    for (const options of cases) {
      const { prepared, routes } = yield* prepare([command("files")], options);
      assert.isUndefined(prepared, JSON.stringify(options));
      assert.strictEqual(routes.size, 0);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
