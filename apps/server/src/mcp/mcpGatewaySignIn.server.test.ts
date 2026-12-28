// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- Runs the real server and its agent as processes.
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  McpServerName,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import { approve, mockUpstream, UPSTREAM_SECRETS } from "./mcpUpstream.testkit.ts";

const DOCS = McpServerName.make("docs");
const BIN = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

// Calls its `docs` MCP server on every prompt and replies with where it went and what it got.
const AGENT = `
import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let docs;
const call = async () => {
  if (docs === undefined) return "no docs server";
  const response = await fetch(docs.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...Object.fromEntries(docs.headers.map(({ name, value }) => [name, value])),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } }),
  });
  const body = await response.text();
  const route = docs.url.includes("/mcp/up/") ? "gateway" : "direct";
  return route + " " + response.status + (body.includes('"text":"done"') ? " done" : "");
};
const models = { currentModelId: "default", availableModels: [{ modelId: "default", name: "Default" }] };
const answer = async ({ method, params }) => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        authMethods: [],
        agentInfo: { name: "docs-caller", version: "1" },
      };
    case "session/new":
    case "session/load":
      docs = params.mcpServers.find(({ name }) => name === "docs");
      return { ...(method === "session/new" ? { sessionId: crypto.randomUUID() } : {}), models };
    case "session/prompt": {
      const text = await call();
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });
      return { stopReason: "end_turn" };
    }
    default:
      return {};
  }
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined || message.method === undefined) return;
  answer(message).then(
    (result) => send({ id: message.id, result }),
    (error) => send({ id: message.id, error: { code: -32603, message: String(error) } }),
  );
});
`;

const decodeTurn = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String, reply: Schema.String })),
);

it.live(
  "a sign-in through the running server reaches the open thread's next turn, and a sign-out ends it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const upstream = yield* mockUpstream;
      upstream.refused.add("");
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-sign-in-" }),
      );
      const home = path.join(root, "home");
      const project = path.join(root, "project");
      const agent = path.join(root, "agent.mjs");
      yield* fs.makeDirectory(path.join(home, "userdata"), { recursive: true });
      yield* fs.makeDirectory(project);
      yield* fs.writeFileString(agent, AGENT);
      yield* fs.writeFileString(
        path.join(home, "userdata", "settings.json"),
        JSON.stringify({
          mcpServers: {
            [DOCS]: { enabled: true, transport: { type: "http", url: `${upstream.base}/mcp` } },
          },
          // Only the fake agent is on, so no run reaches a model.
          providerInstances: {
            ...Object.fromEntries(
              [
                "codex",
                "claudeAgent",
                "cursor",
                "grok",
                "muse",
                "pi",
                "opencode",
                "antigravity",
              ].map((driver) => [driver, { driver, enabled: false }]),
            ),
            docsCaller: {
              driver: "acpRegistry",
              enabled: true,
              config: { source: "local", commandPath: process.execPath, commandArgs: [agent] },
            },
          },
        }),
      );
      const options = {
        cwd: root,
        env: {
          HOME: root,
          USERPROFILE: root,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          XDG_CACHE_HOME: path.join(root, "cache"),
          T3CODE_HOME: home,
          T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        },
        extendEnv: false,
      };
      const cli = Effect.fn("test.cli")(function* (args: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [BIN, ...args], options),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [
            child.stdout.pipe(Stream.decodeText(), Stream.mkString),
            child.stderr.pipe(Stream.decodeText(), Stream.mkString),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        expect(Number(code), `${args.join(" ")}\n${stdout}\n${stderr}`).toBe(0);
        return stdout.trim();
      }, Effect.scoped);

      const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
      const server = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [BIN, "serve", "--host", "127.0.0.1", "--port", String(port)],
          options,
        ),
      );
      const started = yield* Deferred.make<void>();
      let output = "";
      yield* server.all.pipe(
        Stream.decodeText(),
        Stream.runForEach((text) => {
          output += text;
          return /^Token:\s*\S+/m.test(output) ? Deferred.succeed(started, undefined) : Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Effect.raceFirst(
        Deferred.await(started),
        server.exitCode.pipe(
          Effect.flatMap((code) => Effect.die(new Error(`The server exited (${code}): ${output}`))),
        ),
      );

      const token = yield* cli(["auth", "session", "issue", "--token-only"]);
      const origin = `127.0.0.1:${port}`;
      // A socket of its own, as a client opens again after its connection drops.
      const connect = Effect.fn("test.connect")(function* (session: string) {
        const { ticket } = yield* HttpClient.execute(
          HttpClientRequest.post(`http://${origin}/api/auth/websocket-ticket`).pipe(
            HttpClientRequest.bearerToken(session),
          ),
        ).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String })),
          ),
          Effect.provide(FetchHttpClient.layer),
        );
        const protocol = yield* Layer.build(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(
              Socket.layerWebSocket(
                `ws://${origin}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
              ),
            ),
            Layer.provide(RpcSerialization.layerJson),
            Layer.provide(NodeWS.layerWebSocketConstructor),
          ),
        );
        return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
      });
      const client = yield* connect(token);
      const signInState = client[WS_METHODS.mcpGatewayServers]({}).pipe(
        Effect.map(({ servers }) => servers.map(({ name, signIn }) => `${name} ${signIn}`)),
      );

      // The running server looks for icons, and shows none for a server without a favicon.
      expect(yield* client[WS_METHODS.mcpServerIcons]({})).toEqual({ icons: {} });
      expect(upstream.hits.filter(({ path }) => path === "/favicon.ico")).toHaveLength(1);
      yield* cli(["project", "add", project]);
      const opened = yield* cli([
        "thread",
        "start",
        project,
        "Use docs.",
        "--title",
        "Docs",
        "--provider",
        "docsCaller",
        "--model",
        "default",
        "--wait",
        "--json",
      ]).pipe(Effect.flatMap(decodeTurn));
      const nextReply = cli([
        "thread",
        "send",
        opened.threadId,
        "Use docs again.",
        "--wait",
        "--json",
      ]).pipe(
        Effect.flatMap(decodeTurn),
        Effect.map(({ reply }) => reply),
      );
      expect(opened.reply).toBe("direct 401");
      expect(yield* signInState).toEqual(["docs signed-out"]);

      const { authorizationUrl } = yield* client[WS_METHODS.mcpGatewaySignInStart]({
        server: DOCS,
      });
      const completion = { server: DOCS, callbackUrl: approve(authorizationUrl) };
      const other = yield* connect(yield* cli(["auth", "session", "issue", "--token-only"]));
      const refused = yield* other[WS_METHODS.mcpGatewaySignInComplete](completion).pipe(
        Effect.flip,
      );
      expect(refused.message).toContain("Start the sign-in");
      expect(yield* signInState).toEqual(["docs signed-out"]);
      const reconnected = yield* connect(token);
      yield* reconnected[WS_METHODS.mcpGatewaySignInComplete](completion);
      expect(yield* signInState).toEqual(["docs signed-in"]);
      expect(yield* nextReply).toBe("gateway 200 done");

      yield* client[WS_METHODS.mcpGatewaySignOut]({ server: DOCS });
      expect(yield* signInState).toEqual(["docs signed-out"]);
      expect(yield* nextReply).toBe("direct 401");

      const logs = path.join(home, "userdata", "logs");
      const written = yield* Effect.forEach(
        yield* fs.readDirectory(logs, { recursive: true }),
        (file) => fs.readFileString(path.join(logs, file)).pipe(Effect.orElseSucceed(() => "")),
      );
      expect(written.join("").length).toBeGreaterThan(0);
      for (const secret of UPSTREAM_SECRETS) {
        expect([output, ...written].filter((text) => text.includes(secret))).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NetService.layer])),
);
