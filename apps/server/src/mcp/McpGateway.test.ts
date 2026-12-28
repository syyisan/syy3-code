import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type ResolvedMcpServer,
  RunId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpGatewayHttp from "./McpGatewayHttp.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import { agentTools } from "./resolveAgentTools.ts";
import { spawnStdioCommand } from "./StdioCommand.ts";
import { connectStdio, makeStdioRoute } from "./StdioMcp.ts";
import { LARGE_ANSWER, mockUpstream, signIn } from "./mcpUpstream.testkit.ts";

// Live clock throughout: the sign-in's expiry and the handler's refresh check must agree.

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadFenced = ThreadId.make("thread-fenced");
const threadFullAccessLink = ThreadId.make("thread-full-access-link");
const threadAdopted = ThreadId.make("thread-adopted");
const threadAntigravity = ThreadId.make("thread-antigravity");
const claude = ProviderInstanceId.make("claudeAgent");
const antigravity = ProviderInstanceId.make("antigravity");

const scopeOf = (
  threadId: ThreadId,
  providerSessionId: string,
  providerInstanceId = claude,
): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment:gateway-test"),
  requestNamespace: providerSessionId,
  thread: { threadId, providerSessionId, providerInstanceId },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 0,
});

/** Session bearers as the registry would resolve them. */
const sessions = new Map<string, McpThreadInvocationScope>([
  ["session-a", scopeOf(threadA, "credential-a")],
  ["session-b", scopeOf(threadB, "credential-b")],
  ["session-fenced", scopeOf(threadFenced, "credential-fenced")],
  ["session-full-access-link", scopeOf(threadFullAccessLink, "credential-full-access-link")],
  ["session-adopted", scopeOf(threadAdopted, "credential-adopted")],
  ["session-antigravity", scopeOf(threadAntigravity, "credential-antigravity", antigravity)],
  // Still resolves, but thread A has since been given credential-a.
  ["session-a-old", scopeOf(threadA, "credential-a-old")],
]);

const registry = Layer.succeed(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.McpSessionRegistry.of({
    issue: () => Effect.die("unused"),
    resolveInference: () => Effect.undefined,
    issueBackgroundInference: () => Effect.die("unused"),
    attributeHarnessSessions: () => Effect.void,
    harnessSessionThread: () => Effect.undefined,
    resolve: (token) => Effect.succeed(sessions.get(token)),
    touch: () => Effect.void,
    stopExpired: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  }),
);

const makeShared = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provideMerge(layerStores));
  return Layer.mergeAll(
    McpGateway.layer.pipe(
      Layer.provideMerge(McpClientOAuth.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gateway-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
    layerEventSink,
  );
};

const seedThreads = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make("project:gateway-test");
  const modelSelection = { instanceId: claude, model: "claude-test" };
  const threadCreated = (
    threadId: ThreadId,
    providerInstanceId = claude,
    linkOrigin?: OrchestrationV2LinkOrigin,
  ) => ({
    id: EventId.make(`event:create:${threadId}`),
    type: "thread.created" as const,
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId,
      title: threadId,
      providerInstanceId,
      modelSelection: { ...modelSelection, instanceId: providerInstanceId },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(linkOrigin === undefined ? {} : { linkOrigin }),
    },
  });
  const link = { sessionId: "laptop", label: "laptop" };
  yield* sink.write({
    commandId: CommandId.make("command:seed:gateway-threads"),
    events: [
      threadCreated(threadA),
      threadCreated(threadB),
      threadCreated(threadAntigravity, antigravity),
      threadCreated(threadFenced, claude, { ...link, access: "auto" }),
      threadCreated(threadFullAccessLink, claude, { ...link, access: "full-access" }),
      threadCreated(threadAdopted, claude, { ...link, access: "auto", adopted: true }),
    ],
  });
});

const settingsFor = (servers: ReadonlyArray<ResolvedMcpServer>) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: Object.fromEntries(
    servers.map((server) => [server.name, { enabled: true, transport: server.transport }]),
  ),
});

/** The relay as settings currently configure it: these servers. */
const handlerFor = (
  services: Context.Context<
    | McpGateway.McpGateway
    | McpClientOAuth.McpClientOAuth
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
  >,
  options: {
    readonly servers: ReadonlyArray<ResolvedMcpServer>;
    readonly registry?: Layer.Layer<McpSessionRegistry.McpSessionRegistry>;
    readonly settings?: Layer.Layer<ServerSettings.ServerSettingsService>;
    readonly logger?: Layer.Layer<never>;
  },
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        McpGatewayHttp.layer.pipe(
          Layer.provide(McpSignInNotices.layer.pipe(Layer.provide(IdAllocator.layer))),
          Layer.provide(Layer.succeedContext(services)),
          Layer.provide(options.registry ?? registry),
          Layer.provide(
            options.settings ??
              ServerSettings.ServerSettingsService.layerTest({
                mcpServers: settingsFor(options.servers).mcpServers,
              }),
          ),
          Layer.provideMerge(options.logger ?? Layer.empty),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );

const rpc = (method: string, id = 1, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

const setup = Effect.gen(function* () {
  const upstream = yield* mockUpstream;
  const services = yield* Layer.build(makeShared());
  yield* seedThreads.pipe(Effect.provide(services));
  const logs: ResolvedMcpServer = {
    name: "logs",
    transport: {
      type: "http",
      url: `${upstream.base}/mcp`,
      headers: [{ name: "X-Team", value: "core", sensitive: false }],
      oauth: { clientId: "registered", clientSecret: { value: "client-secret", sensitive: true } },
    },
  };
  const unsigned: ResolvedMcpServer = {
    name: "docs",
    transport: { type: "http", url: `${upstream.base}/mcp`, headers: [] },
  };
  const local: ResolvedMcpServer = {
    name: "files",
    transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
  };
  yield* signIn(logs).pipe(Effect.provide(services));
  const gateway = Context.get(services, McpGateway.McpGateway);
  const servers = [unsigned, local, logs];
  const route = (enabled = true) =>
    gateway.route({
      enabled,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      tools: agentTools(servers, []),
    });
  return { upstream, services, gateway, route, logs, servers };
});

const call = (
  handler: (request: Request) => Promise<Response>,
  path: string,
  init: {
    readonly bearer?: string;
    readonly body?: string | ReadableStream<Uint8Array>;
    readonly headers?: object;
  } = {},
) =>
  // Interrupting the effect aborts the request, as an agent that gives up does.
  Effect.promise((signal) =>
    handler(
      new Request(`http://t3.local${path}`, {
        method: "POST",
        body: init.body ?? rpc("initialize"),
        // A streamed body has no Content-Length, which is what the size cap must not rely on.
        ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
        signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }),
          ...init.headers,
        },
      } as RequestInit),
    ),
  );

/** Opens a held tools/call stream and returns its reader once the first event arrived. */
const openHeldStream = Effect.fn("openHeldStream")(function* (
  handler: (request: Request) => Promise<Response>,
) {
  const response = yield* call(handler, "/mcp/up/logs", {
    bearer: "session-a",
    body: rpc("tools/call", 3, { name: "slow" }),
    headers: { "mcp-session-id": "upstream-session" },
  });
  const reader = response.body!.getReader();
  const first = yield* Effect.promise(() => reader.read());
  return { reader, first: new TextDecoder().decode(first.value) };
});

it.live("points every agent at the gateway while it is on", () =>
  Effect.gen(function* () {
    const { route, upstream, gateway } = yield* setup;
    {
      const tools = yield* route();
      const routed = tools.servers.find((server) => server.name === "logs");
      assert.deepStrictEqual(routed?.transport, {
        type: "http",
        url: "http://127.0.0.1:3773/mcp/up/logs",
        headers: [{ name: "Authorization", value: "Bearer session-a", sensitive: true }],
      });
      // Provider config never sees the upstream's address, token, client secret or headers.
      const config = JSON.stringify(routed);
      for (const secret of ["first-access-token", "client-secret", upstream.base, "X-Team"]) {
        assert.notInclude(config, secret);
      }
      // Servers T3 holds no sign-in for keep their own; stdio servers stay direct.
      const docs = tools.servers.find((server) => server.name === "docs")?.transport;
      assert.strictEqual(docs?.type === "http" ? docs.url : undefined, `${upstream.base}/mcp`);
      assert.strictEqual(
        tools.servers.find((server) => server.name === "files")?.transport.type,
        "stdio",
      );
    }
    // A server T3 hasn't signed in to keeps its client, but never the secret from settings.
    const unrouted = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "mail",
            transport: {
              type: "http",
              url: `${upstream.base}/mcp`,
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "mail-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrouted), "mail-secret");
    // Nor one T3 can't relay at all, such as plain HTTP off this machine.
    const unrelayable = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "plain",
            transport: {
              type: "http",
              url: "http://mcp.example/mcp",
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "plain-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrelayable), "plain-secret");
    assert.include(JSON.stringify(unrouted), '"clientId":"mine"');
    assert.include(JSON.stringify(yield* route(false)), upstream.base);
  }).pipe(Effect.scoped),
);

it.live("relays a routed session to its upstream with T3's token added only there", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });

    const initialized = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      headers: { cookie: "t3=session", "mcp-protocol-version": "2025-06-18" },
    });
    assert.strictEqual(initialized.status, 200);
    assert.strictEqual(initialized.headers.get("mcp-session-id"), "upstream-session");
    assert.isNull(initialized.headers.get("set-cookie"));
    const [hit] = upstream.hits;
    assert.strictEqual(hit?.headers.authorization, "Bearer first-access-token");
    assert.strictEqual(hit?.headers["x-team"], "core");
    assert.strictEqual(hit?.headers["mcp-protocol-version"], "2025-06-18");
    assert.isUndefined(hit?.headers.cookie);
    assert.notInclude(JSON.stringify(upstream.hits), "session-a");

    // Streams pass through verbatim, notifications included.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 2),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(called.headers.get("content-type"), "text/event-stream");
    const events = yield* Effect.promise(() => called.text());
    assert.include(events, "notifications/progress");
    assert.include(events, '"text":"done"');
    assert.strictEqual(upstream.hits[1]?.headers["mcp-session-id"], "upstream-session");

    // Events arrive as the upstream sends them, before it finishes.
    const held = yield* openHeldStream(handler);
    assert.include(held.first, "notifications/progress");
    upstream.releaseHeld();
    assert.isTrue((yield* Effect.promise(() => held.reader.read())).done);

    // A token the upstream revoked early is refreshed once and the call retried.
    upstream.refused.add("first-access-token");
    const retried = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(retried.status, 200);
    assert.deepStrictEqual(
      upstream.hits.slice(-2).map((entry) => entry.headers.authorization),
      ["Bearer first-access-token", "Bearer second-access-token"],
    );
  }).pipe(Effect.scoped),
);

it.live("unwraps the literal quotes Antigravity puts around argument keys", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers } = yield* setup;
    yield* route();
    yield* gateway.route({
      enabled: true,
      providerInstanceId: antigravity,
      threadId: threadAntigravity,
      credentialId: "credential-antigravity",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-antigravity",
      tools: agentTools(servers, []),
    });
    const { handler } = yield* handlerFor(services, { servers });
    // Arguments as agy 1.6.4 sends them: declared properties are clean, free-form keys are not.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/call", 2, {
        name: "record_metrics",
        arguments: {
          data: { '"floorplancad-2"': { '"mAP50-95"': 3.5181, '"mAP50@0.25"': 3.7356 } },
        },
      }),
    });
    assert.strictEqual(called.status, 200);
    assert.deepStrictEqual(JSON.parse(upstream.hits[0]!.body).params.arguments, {
      data: { "floorplancad-2": { "mAP50-95": 3.5181, "mAP50@0.25": 3.7356 } },
    });

    // A key that really has quotes arrives wrapped once more; keys that would collide, string
    // values and large numbers stay as sent.
    const send = (bearer: string, data: string) =>
      call(handler, "/mcp/up/logs", {
        bearer,
        body: `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"record_metrics","arguments":{"data":${data}}}}`,
      });
    const quoted = String.raw`[{"\"\\\"q\\\"\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`;
    yield* send("session-antigravity", quoted);
    assert.include(
      upstream.hits[1]!.body,
      String.raw`[{"\"q\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`,
    );
    // Other agents' keys are their own.
    yield* send("session-a", quoted);
    assert.include(upstream.hits[2]!.body, quoted);
  }).pipe(Effect.scoped),
);

it.live("refuses every request it can't tie to the routed session and current settings", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    const status = (
      relay: (request: Request) => Promise<Response>,
      path: string,
      init?: Parameters<typeof call>[2],
    ) => call(relay, path, init).pipe(Effect.map((response) => response.status));

    const unauthenticated = yield* call(handler, "/mcp/up/logs");
    assert.strictEqual(unauthenticated.status, 401);
    // No resource metadata: the agent must not start its own sign-in against the upstream.
    assert.notInclude(unauthenticated.headers.get("www-authenticate") ?? "", "resource_metadata");
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "made-up" }), 401);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-b" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-a-old" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/docs", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/files", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs/extra", { bearer: "session-a" }), 404);
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { origin: "https://evil.example" },
      }),
      403,
    );
    // An upstream session this credential never opened is answered as expired.
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { "mcp-session-id": "someone-elses" },
      }),
      404,
    );
    // The server removed, or moved since the route was made: nothing gets through.
    const { handler: removed } = yield* handlerFor(services, {
      servers: servers.filter((server) => server.name !== "logs"),
    });
    assert.strictEqual(yield* status(removed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    const { handler: moved } = yield* handlerFor(services, {
      servers: [
        { ...logs, transport: { type: "http", url: `${upstream.base}/other`, headers: [] } },
      ],
    });
    assert.strictEqual(yield* status(moved, "/mcp/up/logs", { bearer: "session-a" }), 404);
    // Same address and client, rotated credentials: a header or the client secret.
    if (logs.transport.type !== "http") throw new Error("logs is an HTTP server");
    const rotated = [
      { ...logs.transport, headers: [{ name: "X-Team", value: "other", sensitive: false }] },
      {
        ...logs.transport,
        oauth: { clientId: "registered", clientSecret: { value: "rotated", sensitive: true } },
      },
    ];
    for (const transport of rotated) {
      const { handler: changed } = yield* handlerFor(services, {
        servers: [{ ...logs, transport }],
      });
      assert.strictEqual(yield* status(changed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    }
    // A body past the cap is refused while reading, even without Content-Length.
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 9; index += 1) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", { bearer: "session-a", body: oversized }),
      413,
    );
    assert.deepStrictEqual(upstream.hits, []);
  }).pipe(Effect.scoped),
);

it.live("ends open streams when the credential is revoked or settings change", () =>
  Effect.gen(function* () {
    const { route, services, gateway, servers, logs } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    const revoked = yield* openHeldStream(handler);
    yield* gateway.revokeCredential("credential-a");
    assert.isTrue((yield* Effect.promise(() => revoked.reader.read())).done);
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 404);

    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const changed = yield* openHeldStream(handler);
    yield* gateway.policyChanged(DEFAULT_SERVER_SETTINGS).pipe(Effect.provide(services));
    assert.isTrue((yield* Effect.promise(() => changed.reader.read())).done);

    // Settings that allow it again serve the same route: nothing needs a new session.
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 200);

    // A sign-out ends only that server's relays.
    const kept = yield* openHeldStream(handler);
    yield* gateway.serverChanged({ ...logs, name: "docs" });
    // A project's own server of the same name and address has its own sign-in.
    yield* gateway.serverChanged({ ...logs, projectId: ProjectId.make("project:other") });
    const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
    assert.isTrue(yield* relay!.active);
    yield* gateway.serverChanged(logs);
    assert.isFalse(yield* relay!.active);
    assert.isTrue((yield* Effect.promise(() => kept.reader.read())).done);
  }).pipe(Effect.scoped),
);

it.live("cancels the upstream call when the agent hangs up", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const held = yield* openHeldStream(handler);
    yield* Effect.promise(() => held.reader.cancel());
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("never follows an upstream redirect with the token", () =>
  Effect.gen(function* () {
    const { services, gateway, upstream } = yield* setup;
    const moved: ResolvedMcpServer = {
      name: "moved",
      transport: { type: "http", url: `${upstream.base}/moved`, headers: [] },
    };
    yield* signIn(moved).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      tools: agentTools([moved], []),
    });
    const { handler } = yield* handlerFor(services, { servers: [moved] });
    const response = yield* call(handler, "/mcp/up/moved", { bearer: "session-a" });
    assert.strictEqual(response.status, 502);
    assert.isNull(response.headers.get("location"));
    assert.deepStrictEqual(
      upstream.hits.map((entry) => entry.path),
      ["/moved"],
    );
  }).pipe(Effect.scoped),
);

it.live("ends routes and dispatches already waiting when the thread's route goes away", () =>
  Effect.gen(function* () {
    const { route, services, gateway, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    // A tool switch or other detach forgets the thread's route, open streams included.
    const open = yield* openHeldStream(handler);
    yield* gateway.forgetThread(threadA);
    assert.isTrue((yield* Effect.promise(() => open.reader.read())).done);

    // A call the upstream hasn't answered yet is cancelled there, and refused here.
    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const waiting = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 4, { name: "stall" }),
      headers: { "mcp-session-id": "upstream-session" },
    }).pipe(Effect.forkChild);
    yield* Effect.promise(() => upstream.stallArrived);
    yield* gateway.revokeCredential("credential-a");
    assert.strictEqual((yield* Fiber.join(waiting)).status, 404);
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("asks for a sign-in when a routed grant is lost, and recovers without a restart", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    upstream.refused.add("first-access-token");
    upstream.refused.add("second-access-token");
    const lost = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 5),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(lost.status, 401);
    // The upstream's challenge would send the agent to sign in by itself.
    assert.isNull(lost.headers.get("www-authenticate"));
    assert.include(yield* Effect.promise(() => lost.text()), "mcp_sign_in_required");

    // Signing in again through T3 serves the same routed session on its next request.
    upstream.refused.clear();
    yield* signIn(logs).pipe(Effect.provide(services));
    const recovered = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(recovered.status, 200);

    // Signed out, the open route reaches nothing.
    const oauth = Context.get(services, McpClientOAuth.McpClientOAuth);
    yield* oauth.signOut(logs);
    const before = upstream.hits.length;
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 401);
    assert.strictEqual(upstream.hits.length, before);
  }).pipe(Effect.scoped),
);

it.live("keeps a call running through an unrelated settings change, and ends it for its own", () =>
  Effect.gen(function* () {
    const { route, services, gateway, upstream, servers } = yield* setup;
    yield* route();
    const changes = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
    const watching = yield* PubSub.subscribe(changes);
    let current = settingsFor(servers);
    const { handler } = yield* handlerFor(services, {
      servers,
      settings: Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.sync(() => current),
        streamChanges: Stream.fromSubscription(watching),
      }),
    });
    const change = (settings: typeof current) =>
      Effect.sync(() => (current = settings)).pipe(
        Effect.andThen(PubSub.publish(changes, settings)),
      );
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const held = yield* openHeldStream(handler);
    const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");

    const unrelated = { ...current, threadTitleInstructions: "Short." };
    yield* gateway.policyChanged(unrelated).pipe(Effect.provide(services));
    assert.isTrue(yield* relay!.active);

    // Switched off, through the watch the server runs.
    yield* change(settingsFor(servers.filter(({ name }) => name !== "logs")));
    assert.isTrue((yield* Effect.promise(() => held.reader.read())).done);
    yield* Effect.promise(() => upstream.heldClosed);
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 404);
  }).pipe(Effect.scoped),
);

it.live("ends an open stream when its thread switches the server off", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const held = yield* openHeldStream(handler);
    const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");

    const sink = Context.get(services, EventSink.EventSinkV2);
    const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
    const update = Effect.fnUntraced(function* (
      threadId: ThreadId,
      change: { readonly title?: string; readonly toolOverrides?: ThreadToolOverrides },
    ) {
      const { thread } = yield* projections.getThreadRecords(threadId, []);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:update:${threadId}:${JSON.stringify(change)}`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, ...change },
          },
        ],
      });
    });
    const off = { mcpServers: { logs: false } };
    // Another thread's switch, and a change to this one that leaves its servers alone.
    yield* update(threadB, { toolOverrides: off });
    yield* update(threadA, { title: "Renamed" });
    const settings = Effect.succeed(settingsFor(servers));
    yield* gateway.threadChanged(threadA, settings).pipe(Effect.provide(services));
    assert.isTrue(yield* relay!.active);

    yield* update(threadA, { toolOverrides: off });
    assert.isTrue((yield* Effect.promise(() => held.reader.read())).done);
    yield* Effect.promise(() => upstream.heldClosed);
    assert.isFalse(yield* relay!.active);
  }).pipe(Effect.scoped),
);

it.live("asks the thread to sign in when a call finds no usable sign-in", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers, logs } = yield* setup;
    const sink = Context.get(services, EventSink.EventSinkV2);
    const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
    const notices = (threadId: ThreadId) =>
      projections
        .getThreadRecords(threadId, ["turnItems"])
        .pipe(
          Effect.map(({ turnItems }) =>
            turnItems.flatMap((item) =>
              item.type === "system_notice" ? [[item.mcpSignIn?.server, item.message]] : [],
            ),
          ),
        );
    const startRun = Effect.fnUntraced(function* (threadId: ThreadId, instanceId = claude) {
      const occurredAt = yield* DateTime.now;
      const runId = RunId.make(`run:${threadId}`);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:run:${threadId}`),
            type: "run.created",
            threadId,
            runId,
            occurredAt,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
              userMessageId: MessageId.make(`message:${threadId}`),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: occurredAt,
              startedAt: occurredAt,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
    });
    yield* route();
    yield* gateway.route({
      enabled: true,
      providerInstanceId: antigravity,
      threadId: threadAntigravity,
      credentialId: "credential-antigravity",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-antigravity",
      tools: agentTools(servers, []),
    });
    yield* startRun(threadA);
    yield* startRun(threadAntigravity, antigravity);
    const { handler } = yield* handlerFor(services, {
      servers,
      settings: ServerSettings.layerTest({
        mcpServers: settingsFor(servers).mcpServers,
        providerInstances: {
          [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
          [antigravity]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      }).pipe(Layer.orDie),
    });
    const status = (body: string, bearer = "session-a") =>
      call(handler, "/mcp/up/logs", { bearer, body }).pipe(
        Effect.map((response) => response.status),
      );
    const listTools = rpc("tools/list");
    assert.strictEqual(yield* status(listTools), 200);
    assert.isFalse(yield* gateway.signInRequired(threadA, "logs"));

    upstream.refused.add("first-access-token");
    upstream.refused.add("second-access-token");
    // Claude reports a server that fails to start itself, and asks the gateway why.
    assert.strictEqual(yield* status(rpc("initialize")), 401);
    assert.isTrue(yield* gateway.signInRequired(threadA, "logs"));
    assert.deepStrictEqual(yield* notices(threadA), []);
    // A failed call only T3 can explain; asked for again, it is still one notice.
    assert.strictEqual(yield* status(listTools), 401);
    assert.strictEqual(yield* status(listTools), 401);
    const notice = [["logs", "Sign in to logs in syy3code for the agent to use it."]];
    assert.deepStrictEqual(yield* notices(threadA), notice);
    // Antigravity doesn't report it, so its handshake asks too.
    assert.strictEqual(yield* status(rpc("initialize"), "session-antigravity"), 401);
    assert.deepStrictEqual(yield* notices(threadAntigravity), notice);

    upstream.refused.clear();
    yield* signIn(logs).pipe(Effect.provide(services));
    assert.strictEqual(yield* status(listTools), 200);
    assert.isFalse(yield* gateway.signInRequired(threadA, "logs"));

    // A limited link's thread is never offered a sign-in it couldn't use.
    yield* startRun(threadFenced);
    const signInNotices = yield* McpSignInNotices.McpSignInNotices.pipe(
      Effect.provide(
        McpSignInNotices.layer.pipe(
          Layer.provide(Layer.merge(Layer.succeedContext(services), IdAllocator.layer)),
          Layer.provide(ServerSettings.layerTest({ dismissedMcpSignIns: ["docs"] })),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
    yield* signInNotices.announce(threadFenced, "logs");
    assert.deepStrictEqual(yield* notices(threadFenced), []);

    // Nor is any thread asked again about a server whose notice the user turned off.
    yield* signInNotices.announce(threadA, "docs");
    assert.deepStrictEqual(yield* notices(threadA), notice);
    yield* signInNotices.announce(threadA, "wiki");
    assert.strictEqual((yield* notices(threadA)).length, 2);
  }).pipe(Effect.scoped),
);

it.live("aborting a call that has no answer yet cancels it upstream", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    const waiting = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 4, { name: "stall" }),
    }).pipe(Effect.forkChild);
    yield* Effect.promise(() => upstream.stallArrived);
    yield* Fiber.interrupt(waiting);
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("relays a large answer whole, and calls at the same time", () =>
  Effect.gen(function* () {
    const { route, services, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    const answers = yield* Effect.all(
      Array.from({ length: 8 }, (_, index) =>
        call(handler, "/mcp/up/logs", {
          bearer: "session-a",
          body: rpc("tools/call", index, { name: "large" }),
        }).pipe(Effect.flatMap((response) => Effect.promise(() => response.text()))),
      ),
      { concurrency: "unbounded" },
    );
    for (const [index, answer] of answers.entries()) {
      assert.include(answer, `"id":${index},`);
      assert.include(answer, "x".repeat(LARGE_ANSWER));
    }
  }).pipe(Effect.scoped),
);

it.live("refreshes a refused token once for calls made at the same time", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    upstream.refused.add("first-access-token");
    const statuses = yield* Effect.all(
      Array.from({ length: 5 }, () =>
        call(handler, "/mcp/up/logs", { bearer: "session-a" }).pipe(
          Effect.map((response) => response.status),
        ),
      ),
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200]);
    assert.strictEqual(upstream.refreshes(), 1);
  }).pipe(Effect.scoped),
);

it.live("serves a full-access link's and an adopted thread, never a limited link's", () =>
  Effect.gen(function* () {
    const { services, upstream, gateway, servers } = yield* setup;
    const { handler } = yield* handlerFor(services, { servers });
    for (const [threadId, name, status] of [
      [threadFullAccessLink, "full-access-link", 200],
      [threadAdopted, "adopted", 200],
      // Even with a route on record, such as one made before a mistake elsewhere.
      [threadFenced, "fenced", 404],
    ] as const) {
      yield* gateway.route({
        enabled: true,
        providerInstanceId: claude,
        threadId,
        credentialId: `credential-${name}`,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: `Bearer session-${name}`,
        tools: agentTools(servers, []),
      });
      upstream.hits.length = 0;
      const response = yield* call(handler, "/mcp/up/logs", { bearer: `session-${name}` });
      assert.strictEqual(response.status, status, name);
      assert.strictEqual(upstream.hits.length, status === 200 ? 1 : 0, name);
    }
  }).pipe(Effect.scoped),
);

it.live("accepts only a provider session's live credential", () =>
  Effect.gen(function* () {
    const { services, upstream, gateway, servers } = yield* setup;
    const environmentId = EnvironmentId.make("environment:gateway-test");
    const live = yield* McpSessionRegistry.__testing.make().pipe(
      Effect.provideService(
        HttpServer.HttpServer,
        HttpServer.HttpServer.of({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
          serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
        }),
      ),
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const { handler } = yield* handlerFor(services, {
      servers,
      registry: Layer.succeed(McpSessionRegistry.McpSessionRegistry, live),
    });
    const { config } = yield* live.issue({
      threadId: threadA,
      providerInstanceId: claude,
      inferenceServer: {
        id: "rtx" as never,
        config: { baseUrl: "http://localhost:8888/v1", apiKey: "", enabled: true },
      },
    });
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: config.providerSessionId,
      endpoint: config.endpoint,
      authorizationHeader: config.authorizationHeader,
      tools: agentTools(servers, []),
    });
    const token = config.authorizationHeader.replace(/^Bearer /, "");
    const status = (bearer: string, headers?: object) =>
      call(handler, "/mcp/up/logs", { bearer, ...(headers && { headers }) }).pipe(
        Effect.map((response) => response.status),
      );
    assert.strictEqual(yield* status(token), 200);
    upstream.hits.length = 0;

    // Outside MCP clients, linked environments and signed-in clients use /mcp or the API.
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    for (const peerLink of [false, true]) {
      const client = yield* auth.issueMcpClientSession({
        label: "Client",
        access: "full-access",
        peerLink,
        client: { deviceType: "unknown" },
      });
      assert.strictEqual(yield* status(client.token), 401, peerLink ? "peer link" : "mcp-client");
    }
    assert.strictEqual(yield* status(config.inferenceGateway!.token), 401, "inference");
    assert.strictEqual(
      yield* status("guest-session", { cookie: "t3_guest_share=guest-session" }),
      401,
      "guest",
    );

    // Another thread's live credential, then this thread's own once it is revoked.
    const other = yield* live.issue({ threadId: threadB, providerInstanceId: claude });
    assert.strictEqual(
      yield* status(other.config.authorizationHeader.replace(/^Bearer /, "")),
      404,
      "another thread",
    );
    yield* live.revokeThread(threadA);
    assert.strictEqual(yield* status(token), 401, "revoked");
    assert.deepStrictEqual(upstream.hits, []);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerEnvironment.layerIdentity),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gateway-auth-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.live("keeps tokens, secrets and upstream addresses out of its own answers and logs", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const written: Array<string> = [];
    const { handler } = yield* handlerFor(services, {
      servers,
      logger: Logger.layer([
        Logger.make(({ message, cause }) => {
          written.push(JSON.stringify([message, cause]));
        }),
      ]),
    });
    const texts: Array<string> = [];
    const record = Effect.fnUntraced(function* (init: Parameters<typeof call>[2], path = "logs") {
      const response = yield* call(handler, `/mcp/up/${path}`, init);
      texts.push(
        JSON.stringify([...response.headers]),
        yield* Effect.promise(() => response.text()),
      );
      return response.status;
    });
    assert.strictEqual(yield* record({ bearer: "session-a" }), 200);
    assert.strictEqual(yield* record({ bearer: "session-b" }), 404);
    assert.strictEqual(yield* record({ bearer: "made-up" }), 401);
    upstream.refused.add("first-access-token");
    upstream.refused.add("second-access-token");
    assert.strictEqual(yield* record({ bearer: "session-a" }), 401);
    upstream.refused.clear();
    // The connection drops: the error names no address.
    assert.strictEqual(
      yield* record({ bearer: "session-a", body: rpc("tools/call", 9, { name: "drop" }) }),
      502,
    );
    assert.isAtLeast(written.length, 2);
    const seen = [...texts, ...written].join("\n");
    for (const secret of [
      "client-secret",
      "session-a",
      "session-b",
      "made-up",
      upstream.base,
      "Bearer first-access-token",
      "first-access-token",
      "second-access-token",
      "core",
    ]) {
      assert.notInclude(seen, secret);
    }
  }).pipe(Effect.scoped),
);

it.live(
  "serves a stale catalog only to its session and shares one process for calls and refresh",
  () =>
    Effect.gen(function* () {
      const { route, services, gateway, servers } = yield* setup;
      yield* route();
      const { handler } = yield* handlerFor(services, { servers });
      const routes = yield* gateway.stdio(threadA, "credential-a");
      assert.isDefined(routes);
      const path = "/mcp/up/~files";
      let starts = 0;
      const refreshed = Promise.withResolvers<unknown>();
      const script = `
      let listening=false;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="subscriptions/listen"){ listening=true;return; }
        if(params?.name==="hold"){
          console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"}));
          return;
        }
        const result=method==="server/discover"?{capabilities:{tools:{},resources:{}}}:
          method==="tools/list"?{tools:[{name:"new"}]}:
          {content:[{type:"text",text:listening && params.name+"\\u2028a\\u2029b"}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });
    `;
      const local = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          starts++;
          return connectStdio(
            spawnStdioCommand(
              {
                command: process.execPath,
                args: ["-e", script],
                shell: false,
                cwd: process.cwd(),
                env: process.env,
              },
              { platform: HostProcess.Platform.defaultValue() },
            ),
            push,
          );
        },
        {
          stateless: true,
          handshake: { capabilities: { tools: { listChanged: true } }, instructions: "Use echo" },
          pages: {
            '["tools/list",null]': { result: { tools: [{ name: "echo" }] } },
            '["resources/templates/list",null]': { result: { resourceTemplates: [] } },
          },
        },
        () => "ours",
        Effect.void,
        30_000,
        (catalog, complete) =>
          Effect.sync(() => refreshed.resolve({ pages: catalog.pages, complete })),
      );
      routes.set("~files", local);
      yield* Effect.addFinalizer(() => Effect.promise(local.close));
      const auth = { bearer: "session-a" };
      // Settings can change while the adapter is reading the catalog, before it registers this route.
      const { handler: without } = yield* handlerFor(services, {
        servers: servers.filter((server) => server.name !== "files"),
      });
      const refused = yield* call(without, path, { ...auth, body: rpc("server/discover") });
      assert.strictEqual(refused.status, 404);
      const init = yield* call(handler, path, { ...auth, body: rpc("server/discover") });
      assert.include(yield* Effect.promise(() => init.text()), "Use echo");
      const list = yield* call(handler, path, { ...auth, body: rpc("tools/list", 2) });
      assert.include(yield* Effect.promise(() => list.text()), "echo");
      const listener = yield* call(handler, path, {
        ...auth,
        body: rpc("subscriptions/listen", 9, {
          notifications: { toolsListChanged: true, resourcesListChanged: true },
        }),
      });
      const reader = listener.body!.getReader();
      const ack = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value);
      assert.include(ack, "notifications/subscriptions/acknowledged");
      assert.include(ack, '"toolsListChanged":true');
      assert.notInclude(ack, "resourcesListChanged");
      const body = rpc("tools/call", 3, { name: "echo" });
      for (const bearer of ["session-b", "session-a-old", "outside"]) {
        assert.isAtLeast((yield* call(handler, path, { ...auth, body, bearer })).status, 400);
      }
      assert.strictEqual(
        (yield* call(handler, path, { ...auth, body, headers: { origin: "https://example.org" } }))
          .status,
        403,
      );
      assert.strictEqual(starts, 0);
      const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
      assert.isDefined(relay);
      servers.splice(
        servers.findIndex((server) => server.name === "docs"),
        1,
      );
      yield* route();
      assert.isFalse(yield* relay.active);
      // The client can reuse its list request ID while the refresh is pending.
      for (const id of [2, 4]) {
        const response = yield* call(handler, path, {
          ...auth,
          body: rpc("tools/call", id, { name: "echo" }),
        });
        assert.include(yield* Effect.promise(() => response.text()), "echo\u2028a\u2029b");
      }
      assert.strictEqual(starts, 1);
      assert.deepEqual(yield* Effect.promise(() => refreshed.promise), {
        pages: { '["tools/list",null]': { result: { tools: [{ name: "new" }] } } },
        complete: true,
      });
      const hold = (id: number) =>
        Effect.gen(function* () {
          const pending = yield* call(handler, path, {
            ...auth,
            body: rpc("tools/call", id, { name: "hold" }),
          }).pipe(Effect.forkChild);
          const notice = yield* Effect.promise(() => reader.read());
          assert.include(
            new TextDecoder().decode(notice.value),
            "notifications/tools/list_changed",
          );
          return pending;
        });
      const cancelled = yield* hold(5);
      yield* call(handler, path, {
        ...auth,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 5 },
        }),
      });
      const response = yield* Fiber.join(cancelled);
      assert.include(yield* Effect.promise(() => response.text()), "cancelled");
      const held = yield* hold(6);
      const settings = DEFAULT_SERVER_SETTINGS;
      yield* gateway
        .policyChanged({
          ...settings,
          mcpServers: { files: { enabled: true, transport: local.transport } },
        })
        .pipe(Effect.provide(services));
      assert.isTrue(routes.has("~files"));
      yield* gateway.policyChanged(settings).pipe(Effect.provide(services));
      const stopped = yield* Fiber.join(held);
      assert.include(yield* Effect.promise(() => stopped.text()), "error");
      assert.isTrue((yield* Effect.promise(() => reader.read())).done);
      assert.strictEqual((yield* call(handler, path, { ...auth, body })).status, 404);
    }).pipe(Effect.scoped),
);

it.live(
  "stops a session's commands when its credential or thread goes, or T3 stops serving it",
  () =>
    Effect.gen(function* () {
      const { gateway, route } = yield* setup;
      let stops = 0;
      const open = Effect.gen(function* () {
        yield* route();
        const routes = yield* gateway.stdio(threadA, "credential-a");
        assert.isDefined(routes);
        assert.isUndefined(yield* gateway.stdio(threadA, "credential-a-old"));
        const command = yield* makeStdioRoute(
          { name: "files", transport: { type: "stdio", command: "files-mcp", args: [], env: [] } },
          () => {
            let closed = false;
            return {
              get closed() {
                return closed;
              },
              stopped: Promise.resolve(),
              close: () => {
                if (!closed) stops++;
                closed = true;
              },
              send: () => {},
              initialize: async () => ({}),
              ask: async () => ({ result: { capabilities: {} } }),
            };
          },
          undefined,
          () => "session",
          Effect.void,
        );
        yield* command.handle("POST", undefined, new TextEncoder().encode(rpc("initialize")));
        routes.set("~files", command);
        return routes;
      });
      const ends = [
        gateway.revokeCredential("credential-a"),
        gateway.forgetThread(threadA),
        route(false),
        gateway.route({
          enabled: true,
          providerInstanceId: claude,
          threadId: threadA,
          credentialId: "credential-a-new",
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer session-a-new",
          tools: agentTools([], []),
        }),
      ];
      // An expired credential can come back, so its route stays.
      const kept = yield* open;
      yield* gateway.stopCommands(new Set(["credential-b"]));
      assert.strictEqual(stops, 0);
      yield* gateway.stopCommands(new Set(["credential-a"]));
      assert.strictEqual(stops, 1);
      assert.strictEqual(kept.size, 1);
      yield* gateway.forgetThread(threadA);
      stops = 0;
      for (const [index, end] of ends.entries()) {
        const routes = yield* open;
        yield* route();
        assert.strictEqual(stops, index);
        yield* end;
        assert.strictEqual(stops, index + 1);
        assert.strictEqual(routes.size, 0);
      }
    }).pipe(Effect.scoped),
);

it.effect("stops the commands of an idle session whose credential expired", () =>
  Effect.gen(function* () {
    const stopped = yield* Deferred.make<ReadonlySet<string>>();
    const expired = yield* Ref.make<ReadonlySet<string>>(new Set());
    yield* Layer.build(
      McpGatewayHttp.layerExpiryWatch.pipe(
        Layer.provide(
          Layer.mock(McpGateway.McpGateway)({
            stopCommands: (ids) =>
              ids.size > 0 ? Deferred.succeed(stopped, new Set(ids)) : Effect.void,
          }),
        ),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            stopExpired: (stop) => Ref.get(expired).pipe(Effect.flatMap(stop)),
          }),
        ),
      ),
    );
    yield* TestClock.adjust("5 minutes");
    yield* Ref.set(expired, new Set(["credential-a"]));
    yield* TestClock.adjust("5 minutes");
    assert.deepEqual([...(yield* Deferred.await(stopped))], ["credential-a"]);
  }).pipe(Effect.scoped),
);
