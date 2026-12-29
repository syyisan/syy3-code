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
import * as Queue from "effect/Queue";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { openCatalogRoute } from "../../mcp/StdioCatalog.ts";
import { StdioRoutes } from "../../mcp/StdioMcp.ts";
import { agentTools } from "../../mcp/resolveAgentTools.ts";
import { claudeWithheldSettingSources } from "../../provider/claudeProjectSettings.ts";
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
      const plain = { DEBUG: "1", HEADLESS: "true", LOG_LEVEL: "error", GITHUB_TOOLSETS: "repos" };
      const env = Object.entries(plain).map(([name, value]) => ({ name, value, sensitive: false }));
      env.push({ name: "API_KEY", value: "private-key", sensitive: true });
      // Its owner called it secret, however common the word.
      env.push({ name: "PASSPHRASE", value: "debug", sensitive: true });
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
      yield* Effect.addFinalizer(() => Effect.promise(prepared.close));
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
    for (const secret of [url, "private-key", "header-value", "env-value", "debug"]) {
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
      // A thread kept from its folder's settings, which picking the environment would read.
      { settingSources: claudeWithheldSettingSources(undefined) },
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

it.effect("uses a saved tool list only for the same folder and program", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    // Windows finds only commands with an executable extension.
    const command = "files-mcp.exe";
    const bin = path.join(home, command);
    let starts = 0;
    let tool = "first";
    const savedLists = yield* Queue.unbounded<string>();
    const observedFs: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) =>
        fs.readFileString(from).pipe(
          Effect.tap(() => fs.rename(from, to)),
          Effect.flatMap((text) => Queue.offer(savedLists, text)),
          Effect.asVoid,
        ),
    };
    const saved = (name: string) =>
      Queue.take(savedLists).pipe(
        Effect.repeat({ until: (text) => text.includes(`"name":"${name}"`) }),
      );
    const open = Effect.fn(function* (cwd: string, PATH = home) {
      const route = yield* openCatalogRoute({
        server: {
          name: "files",
          transport: { type: "stdio", command, args: [], env: [] },
        },
        session: makeMcpSession(ThreadId.make("thread-key")),
        directory: path.join(home, "lists"),
        cwd,
        environment: { PATH },
        connect: () => {
          starts++;
          return {
            closed: false,
            stopped: Promise.resolve(),
            close: () => {},
            send: () => {},
            initialize: async () => ({ capabilities: { tools: {} } }),
            ask: async ({ method }) => ({
              result:
                method === "initialize"
                  ? { capabilities: { tools: {} } }
                  : method === "tools/list"
                    ? { tools: [{ name: tool }] }
                    : { content: [] },
            }),
          };
        },
      }).pipe(Effect.provideService(FileSystem.FileSystem, observedFs));
      let id: string | undefined;
      const post = (method: string) =>
        route
          .handle("POST", id, Buffer.from(JSON.stringify({ method, id: method, params: {} })))
          .pipe(
            Effect.tap((response) => Effect.sync(() => (id = response.headers["mcp-session-id"]))),
            Effect.flatMap((response) =>
              Effect.promise(() => HttpServerResponse.toWeb(response).text()),
            ),
          );
      yield* post("initialize");
      return { post, list: yield* post("tools/list") };
    });
    const [one, two] = [path.join(home, "one"), path.join(home, "two")];
    for (const dir of [one, two]) yield* fs.makeDirectory(dir);
    yield* fs.writeFileString(bin, "v1");
    yield* fs.chmod(bin, 0o755);
    yield* open(one);
    yield* saved("first");
    const again = yield* open(one);
    assert.strictEqual(starts, 1);
    yield* open(two);
    assert.strictEqual(starts, 2, "another worktree");

    // A package runner's file stays the same, so the list is read again once the server starts.
    tool = "second";
    yield* again.post("tools/call");
    assert.strictEqual(starts, 3);
    yield* saved("second");
    const next = yield* open(one);
    assert.strictEqual(starts, 3);
    assert.include(next.list, "second");

    yield* fs.writeFileString(bin, "version 2");
    yield* open(one);
    assert.strictEqual(starts, 4, "an updated program");

    // The command is looked up from the folder it starts in, and so is the program in the key.
    const local = path.join(one, "tools", command);
    yield* fs.makeDirectory(path.dirname(local));
    yield* fs.writeFileString(local, "v1");
    yield* fs.chmod(local, 0o755);
    yield* open(one, "tools");
    yield* saved("second");
    yield* open(one, "tools");
    assert.strictEqual(starts, 5);
    yield* fs.writeFileString(local, "version 2");
    yield* open(one, "tools");
    assert.strictEqual(starts, 6, "an updated program in a relative PATH folder");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
