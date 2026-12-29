// @effect-diagnostics nodeBuiltinImport:off
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type McpServerConfigWrite,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderMcpSignInError,
  ProviderSessionId,
  ProviderThreadId,
  ServerSettingsError,
  type ServerSettingsPatch,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSignInCleanup from "../mcp/McpSignInCleanup.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { approve, mockUpstream, UPSTREAM_SECRETS } from "../mcp/mcpUpstream.testkit.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-sign-in");
const providerThreadId = ProviderThreadId.make("provider-thread-sign-in");
const providerSessionId = ProviderSessionId.make("provider-session-sign-in");
const mine = AuthSessionId.make("session-mine");
const claude = ProviderInstanceId.make("claudeAgent");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const card = { threadId, providerThreadId, server: "logs" };
const projectId = liveThreadShell(threadId).projectId;
const AGENT_PAGE = "https://agent.example/authorize";
const AGENT_CALLBACK = "http://127.0.0.1:4000/callback?code=agent";
const gatewayOff = {
  schemaVersion: 1 as const,
  organization: "Example Corp",
  limits: { mcpGateway: false },
};

const http = (url: string, extra: object = {}) =>
  ({
    enabled: true,
    transport: { type: "http", url, headers: [], ...extra },
  }) satisfies McpServerConfigWrite;

interface HarnessOptions {
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly policy?: typeof gatewayOff;
  /** The agent has no sign-in of its own. */
  readonly agentCannot?: boolean;
  /** Forgetting a sign-in waits until settings have the server again. */
  readonly slowCleanup?: boolean;
  /** Settings can't be read while the first sign-in is forgotten. */
  readonly unreadCleanup?: boolean;
  readonly layer?: Layer.Layer<never>;
  /** Addresses asked for an icon, each of which has one. */
  readonly icons?: Array<string>;
}

const makeHarness = Effect.fn("makeHarness")(function* (
  options: HarnessOptions = {},
  servers: (base: string) => Record<string, McpServerConfigWrite> = (base) => ({
    logs: http(`${base}/mcp`),
  }),
) {
  const upstream = yield* mockUpstream;
  const shell = {
    ...liveThreadShell(threadId),
    ...(options.linkOrigin === undefined ? {} : { linkOrigin: options.linkOrigin }),
    ...(options.toolOverrides === undefined ? {} : { toolOverrides: options.toolOverrides }),
  };
  const agent: Array<string> = [];
  const withheld: Array<boolean | undefined> = [];
  const mcpSignIn: ProviderAdapter.ProviderAdapterV2McpSignIn = {
    start: ({ withholdProjectConfig }) =>
      Effect.sync(() => {
        agent.push("start");
        withheld.push(withholdProjectConfig);
        return { authorizationUrl: AGENT_PAGE };
      }),
    complete: ({ callbackUrl }) => Effect.sync(() => void agent.push(callbackUrl)),
  };
  const signedOut = yield* Queue.unbounded<string>();
  let unread = options.unreadCleanup === true;
  let reading = true;
  const whileUnread = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      if (!unread) return effect;
      unread = false;
      reading = false;
      return effect.pipe(Effect.ensuring(Effect.sync(() => (reading = true))));
    });
  const layerSettings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (settings) =>
      ServerSettings.ServerSettingsService.of({
        ...settings,
        getSettings: Effect.suspend(() =>
          reading
            ? settings.getSettings
            : Effect.fail(
                new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "read-file",
                  cause: "unread",
                }),
              ),
        ),
      }),
    ),
  ).pipe(Layer.provide(ServerSettings.layer));
  const layerOAuth = Layer.effect(
    McpClientOAuth.McpClientOAuth,
    Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const settings = yield* ServerSettings.ServerSettingsService;
      const configuredAgain = (name: string) =>
        settings.getSettings.pipe(
          Effect.repeat({ until: ({ mcpServers }) => Object.hasOwn(mcpServers, name) }),
          Effect.orDie,
        );
      return McpClientOAuth.McpClientOAuth.of({
        ...oauth,
        signOut: (server, unless) =>
          (options.slowCleanup === true ? configuredAgain(server.name) : Effect.void).pipe(
            Effect.andThen(whileUnread(oauth.signOut(server, unless))),
            Effect.tap(() => Queue.offer(signedOut, server.name)),
          ),
      });
    }),
  ).pipe(Layer.provide(McpClientOAuth.layer));
  const layerThreads = Layer.mergeAll(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: () => Effect.succeed(shell),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.succeed({
          ...idleThreadProjection(shell),
          providerThreads: [
            {
              id: providerThreadId,
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: claude,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        }),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      get: () =>
        Effect.succeedSome(
          (options.agentCannot === true
            ? {}
            : { mcpSignIn }) as ProviderAdapter.ProviderAdapterV2SessionRuntime,
        ),
    }),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(McpSignIn.layer, McpSignInCleanup.layer).pipe(
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provideMerge(McpGateway.layer),
      Layer.provideMerge(layerOAuth),
      Layer.provideMerge(
        options.icons === undefined
          ? Layer.empty
          : Layer.mock(McpServerIcons.McpServerIcons)({
              iconFor: (url) =>
                Effect.sync(
                  () => (options.icons?.push(url), `data:image/png;base64,${url.length}`),
                ),
            }),
      ),
      Layer.provideMerge(layerThreads),
      Layer.provideMerge(
        // Saved before the cleanup watch starts, as on a server that has run before.
        Layer.effectDiscard(
          Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
            settings.updateSettings({ mcpServers: servers(upstream.base) }),
          ),
        ).pipe(Layer.provideMerge(layerSettings)),
      ),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest(options.policy)),
      Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-sign-in-test-" })),
      ),
      Layer.provideMerge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
      ),
      Layer.provideMerge(options.layer ?? Layer.empty),
    ),
  );
  const signIn = Context.get(services, McpSignIn.McpSignIn);
  const settings = Context.get(services, ServerSettings.ServerSettingsService);
  const oauth = Context.get(services, McpClientOAuth.McpClientOAuth);
  const gateway = Context.get(services, McpGateway.McpGateway);
  const mcpSessions = Context.get(services, McpProviderSessions.McpProviderSessions);
  const save = (patch: ServerSettingsPatch) => settings.updateSettings(patch);
  const signInFromSettings = Effect.fnUntraced(function* (server = "logs", project?: ProjectId) {
    const target = { server, ...(project === undefined ? {} : { projectId: project }) };
    const { authorizationUrl } = yield* signIn.gatewaySignInStart(target, mine);
    yield* signIn.gatewaySignInComplete(
      { ...target, callbackUrl: approve(authorizationUrl) },
      mine,
    );
  });
  const holds = (url: string, project?: ProjectId) =>
    oauth.holdsToken({
      name: "logs",
      transport: { type: "http", url, headers: [] },
      ...(project === undefined ? {} : { projectId: project }),
    });
  /** Whether the secret store's files still hold any part of a sign-in. */
  const savedTokens = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { secretsDir } = Context.get(services, ServerConfig.ServerConfig);
    const files = yield* Effect.forEach(yield* fs.readDirectory(secretsDir), (file) =>
      fs.readFileString(`${secretsDir}/${file}`),
    );
    return UPSTREAM_SECRETS.some((token) => files.some((text) => text.includes(token)));
  });
  /** Prepares the thread's session as the session manager does. */
  const route = settings.getSettings.pipe(
    Effect.flatMap((current) =>
      gateway.route({
        enabled: true,
        providerInstanceId: claude,
        threadId,
        credentialId: "credential",
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer session",
        tools: resolveAgentTools(current, projectId, options.toolOverrides),
      }),
    ),
  );
  const status = (server = "logs") =>
    signIn
      .gatewayServers({})
      .pipe(Effect.map(({ servers: rows }) => rows.find(({ name }) => name === server)?.signIn));
  return {
    agent,
    withheld,
    gateway,
    holds,
    mcpSessions,
    oauth,
    route,
    save,
    savedTokens,
    settings,
    signedOut,
    signIn,
    signInFromSettings,
    status,
    upstream,
    url: `${upstream.base}/mcp`,
  };
});

const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.live("signs in from settings, serves the sign-in to threads, and signs out", () =>
  Effect.gen(function* () {
    const { gateway, route, signIn, signInFromSettings, status, url } = yield* makeHarness();
    assert.equal(yield* status(), "signed-out");
    yield* route;
    assert.isFalse(yield* gateway.routes(threadId, "logs"));
    yield* signInFromSettings();
    assert.equal(yield* status(), "signed-in");
    // What the session manager compares at the next message, so its session reopens.
    assert.notDeepEqual(yield* gateway.routed(threadId), yield* gateway.routable(threadId));
    const { servers } = yield* route;
    assert.include(JSON.stringify(servers), "/mcp/up/logs");
    assert.notInclude(JSON.stringify(servers), url);
    const relay = yield* gateway.upstream(
      { thread: { threadId, providerSessionId: "credential" } } as never,
      "logs",
    );
    assert.isTrue(yield* relay!.active);

    yield* signIn.gatewaySignOut({ server: "logs" });
    assert.isFalse(yield* relay!.active);
    assert.equal(yield* status(), "signed-out");
    assert.deepEqual(yield* gateway.routable(threadId), []);
    // Signing out twice changes nothing.
    yield* signIn.gatewaySignOut({ server: "logs" });
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("a sign-in turns the server's dismissed notice back on, and no other's", () =>
  Effect.gen(function* () {
    const { save, settings, signIn, signInFromSettings } = yield* makeHarness();
    const dismissed = settings.getSettings.pipe(
      Effect.map(({ dismissedMcpSignIns }) => dismissedMcpSignIns),
    );
    const dismiss = save({ dismissedMcpSignIns: ["other", "logs"] });
    yield* dismiss;
    yield* signIn.start(card, mine);
    assert.deepEqual(yield* dismissed, ["other", "logs"]);
    yield* signIn.complete({ ...card, callbackUrl: AGENT_CALLBACK }, mine);
    assert.deepEqual(yield* dismissed, ["other"]);
    yield* dismiss;
    yield* signInFromSettings();
    assert.deepEqual(yield* dismissed, ["other"]);
    // T3 holds the sign-in now, so the card only has to say so.
    yield* dismiss;
    assert.isNull((yield* signIn.start(card, mine)).authorizationUrl);
    assert.deepEqual(yield* dismissed, ["other"]);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live(
  "a sign-in takes the server off the list of failed ones, and only for who it signed in",
  () =>
    Effect.gen(function* () {
      const { mcpSessions, route, signIn, signInFromSettings } = yield* makeHarness();
      const other = ThreadId.make("thread-other");
      for (const id of [threadId, other]) {
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment"),
          threadId: id,
          providerSessionId: `credential-${id}`,
          providerInstanceId: claude,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer session",
          browserToolsAvailable: false,
          tools: yield* route,
        });
      }
      const report = (id: ThreadId) =>
        mcpSessions.reportStartup(id, claude, "logs", {
          canDisable: true,
          signIn: { threadId: id, providerThreadId },
        });
      const waiting = mcpSessions.startupFailures.pipe(
        Effect.map((failures) => failures.map(({ signIn }) => signIn?.threadId)),
      );
      yield* report(other);
      yield* report(threadId);
      assert.deepEqual(yield* waiting, [threadId]);
      yield* signIn.start(card, mine);
      assert.deepEqual(yield* waiting, [threadId], "only started");
      yield* signIn.complete({ ...card, callbackUrl: AGENT_CALLBACK }, mine);
      assert.deepEqual(yield* waiting, [other]);
      yield* signInFromSettings();
      assert.deepEqual(yield* waiting, []);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("leaves a card's sign-in to the agent while T3 has none of its own", () =>
  Effect.gen(function* () {
    const { agent, route, signIn, status, upstream } = yield* makeHarness();
    yield* route;
    const started = yield* signIn.start(card, mine);
    assert.deepEqual(started, { authorizationUrl: AGENT_PAGE, signedInAt: null });
    yield* signIn.complete({ ...card, callbackUrl: AGENT_CALLBACK }, mine);
    assert.deepEqual(agent, ["start", AGENT_CALLBACK]);
    // T3 asked the server nothing, and holds nothing.
    assert.equal(upstream.discoveries(), 0);
    assert.equal(yield* status(), "signed-out");
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live.each<{ readonly name: string; readonly options?: HarnessOptions; readonly oauth?: object }>(
  [
    { name: "a client from settings", oauth: { oauth: { clientId: "registered" } } },
    { name: "an agent without a sign-in", options: { agentCannot: true } },
  ],
)("T3 signs in what only it can: $name", ({ options, oauth = {} }) =>
  Effect.gen(function* () {
    const { agent, signIn, status } = yield* makeHarness(options, (base) => ({
      logs: http(`${base}/mcp`, oauth),
    }));
    const { authorizationUrl, byT3 } = yield* signIn.start(card, mine);
    assert.isTrue(byT3);
    yield* signIn.complete({ ...card, callbackUrl: approve(authorizationUrl!) }, mine);
    assert.deepEqual(agent, []);
    assert.equal(yield* status(), "signed-in");
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("keeps a server T3 signed in to with T3, until T3 is signed out", () =>
  Effect.gen(function* () {
    const { agent, gateway, holds, oauth, route, signIn, signInFromSettings, upstream, url } =
      yield* makeHarness();
    yield* signInFromSettings();
    // The session opened before the sign-in, so its card needs nothing more.
    const known = yield* signIn.start(card, mine);
    assert.isNull(known.authorizationUrl);
    assert.isNotNull(known.signedInAt);

    yield* route;
    const before = yield* gateway.routed(threadId);
    const again = yield* signIn.start(card, mine);
    yield* signIn.complete({ ...card, callbackUrl: approve(again.authorizationUrl!) }, mine);
    // The same server, but a new sign-in: a session that failed to connect must reopen.
    assert.notDeepEqual(yield* gateway.routable(threadId), before);

    // The service revokes it, and T3 can't refresh.
    const server = { name: "logs", transport: { type: "http" as const, url, headers: [] } };
    upstream.refuseRefresh();
    yield* oauth.accessToken(server, "first-access-token");
    assert.isFalse(yield* holds(url));
    assert.include((yield* signIn.start(card, mine)).authorizationUrl!, upstream.base);
    assert.deepEqual(agent, []);

    yield* gateway.forgetThread(threadId);
    yield* signIn.gatewaySignOut({ server: "logs" });
    assert.equal((yield* signIn.start(card, mine)).authorizationUrl, AGENT_PAGE);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

const link = { sessionId: "laptop", label: "laptop" };
it.live.each<{
  readonly name: string;
  readonly options: HarnessOptions;
  readonly t3: boolean;
}>([
  {
    name: "a limited link's thread",
    options: { linkOrigin: { ...link, access: "auto" } },
    t3: false,
  },
  { name: "a thread from a link of unknown access", options: { linkOrigin: link }, t3: false },
  {
    name: "any thread under a policy without the gateway",
    options: { policy: gatewayOff },
    t3: false,
  },
  {
    name: "a thread with the server switched off",
    options: { toolOverrides: { mcpServers: { logs: false } } },
    t3: false,
  },
  {
    name: "a full-access link's thread",
    options: { linkOrigin: { ...link, access: "full-access" } },
    t3: true,
  },
  {
    name: "an adopted thread",
    options: { linkOrigin: { ...link, access: "auto", adopted: true } },
    t3: true,
  },
])("T3 signs in for $name: $t3", ({ options, t3 }) =>
  Effect.gen(function* () {
    // Only T3 could sign this one in, so nothing but the thread rules it out.
    const { agent, signIn, upstream, withheld } = yield* makeHarness(options, (base) => ({
      logs: http(`${base}/mcp`, { oauth: { clientId: "registered" } }),
    }));
    const { authorizationUrl } = yield* signIn.start(card, mine);
    assert.equal(authorizationUrl!.startsWith(upstream.base), t3);
    assert.deepEqual(agent, t3 ? [] : ["start"]);
    assert.deepEqual(withheld, t3 ? [] : [options.linkOrigin !== undefined]);
    if (!t3) assert.equal(upstream.discoveries(), 0);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("only the sign-in that was started can be completed", () =>
  Effect.gen(function* () {
    const { agent, holds, save, signIn, url } = yield* makeHarness({}, (base) => ({
      logs: http(`${base}/mcp`, { oauth: { clientId: "registered" } }),
    }));
    const failure = (callbackUrl: string, input: Partial<typeof card> = {}) =>
      signIn.complete({ ...card, ...input, callbackUrl }, mine).pipe(Effect.flip);
    // Nobody started one: it is neither T3's nor passed on to the agent.
    assert.include((yield* failure(AGENT_CALLBACK)).detail, "Start the sign-in");

    const first = (yield* signIn.start(card, mine)).authorizationUrl!;
    // Another thread can't finish it, and neither can someone without its state.
    const other = { threadId: ThreadId.make("thread-other") };
    assert.include((yield* failure(approve(first), other)).detail, "Start the sign-in");
    const forged = new URL(approve(first));
    forged.searchParams.set("state", "guessed");
    assert.include((yield* failure(forged.toString())).detail, "isn't from this sign-in");
    const elsewhere = yield* signIn
      .gatewaySignInComplete({ server: "logs", callbackUrl: approve(first) }, mine)
      .pipe(Effect.flip);
    assert.include(elsewhere.detail, "Start the sign-in");

    // Nor can another signed-in client, or this one from settings, even with the whole address.
    const theirs = yield* signIn
      .complete({ ...card, callbackUrl: approve(first) }, AuthSessionId.make("session-theirs"))
      .pipe(Effect.flip);
    assert.include(theirs.detail, "Start the sign-in");
    assert.isFalse(yield* holds(url));

    // A newer start replaces it.
    const second = (yield* signIn.start(card, mine)).authorizationUrl!;
    assert.include((yield* failure(approve(first))).detail, "isn't from this sign-in");
    // Settings moved on meanwhile: the old address must not get a sign-in.
    yield* save({ mcpServers: { logs: { ...http(url), enabled: false } } });
    assert.include((yield* failure(approve(second))).detail, "Start the sign-in");
    assert.isFalse(yield* holds(url));
    assert.deepEqual(agent, []);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("a policy without the gateway stops sign-ins from settings but not a sign-out", () =>
  Effect.gen(function* () {
    const { signIn, upstream } = yield* makeHarness({ policy: gatewayOff });
    const refused = yield* signIn.gatewaySignInStart({ server: "logs" }, mine).pipe(Effect.flip);
    assert.instanceOf(refused, ProviderMcpSignInError);
    assert.include(refused.detail, "Example Corp");
    assert.deepEqual(yield* signIn.gatewayServers({}), {
      enabled: false,
      servers: [
        {
          name: "logs",
          summary: `${upstream.base}/mcp`,
          unavailable: "labs-off",
          signIn: "no-sign-in",
        },
      ],
    });
    assert.equal(upstream.discoveries(), 0);
    yield* signIn.gatewaySignOut({ server: "logs" });
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("doesn't sign in to an address with a variable, and says what to change", () => {
  const environment: Record<string, string> = { SHELL: "/bin/false" };
  return Effect.gen(function* () {
    const { agent, signIn, upstream } = yield* makeHarness({}, (base) => {
      environment.LOGS_ORIGIN = base;
      return {
        logs: http("${LOGS_ORIGIN}/mcp", { oauth: { clientId: "registered" } }),
        unset: http("${NOT_SET}/mcp"),
        header: http(`${base}/mcp`, {
          headers: [{ name: "X-Team", value: "${NOT_SET}", sensitive: false }],
        }),
      };
    });
    const reason = "write the URL of logs without variables";
    const start = (server: string) =>
      signIn.gatewaySignInStart({ server }, mine).pipe(
        Effect.flip,
        Effect.map(({ detail }) => detail),
      );
    assert.include(yield* start("logs"), reason);
    assert.include(yield* start("unset"), "without variables");
    assert.include(yield* start("header"), "variable that isn't set");
    // From a thread too, and its agent isn't sent there instead.
    assert.include((yield* Effect.flip(signIn.start(card, mine))).detail, reason);
    assert.deepEqual(agent, []);

    const listed = yield* signIn.gatewayServers({});
    assert.deepEqual(
      listed.servers.map(({ name, unavailable, signIn: state }) => [name, unavailable, state]),
      [
        ["header", "insecure-address", "no-sign-in"],
        ["logs", "insecure-address", "no-sign-in"],
        ["unset", "insecure-address", "no-sign-in"],
      ],
    );
    assert.equal(listed.servers[1]!.summary, "${LOGS_ORIGIN}/mcp");
    assert.equal(upstream.discoveries(), 0);
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provide(nodeLayer),
  );
});

it.live("tries a sign-in's cleanup again when settings couldn't be read", () =>
  Effect.gen(function* () {
    const { holds, save, savedTokens, signedOut, signInFromSettings, upstream, url } =
      yield* makeHarness({ unreadCleanup: true });
    yield* signInFromSettings();
    yield* save({ mcpServers: { logs: null } });
    yield* save({ mcpServers: { other: http(`${upstream.base}/other`) } });
    assert.equal(yield* Queue.take(signedOut), "logs");
    assert.isFalse(yield* holds(url));
    assert.isFalse(yield* savedTokens);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

const otherProject = ProjectId.make("project:other");
const removals: ReadonlyArray<{
  readonly name: string;
  readonly change: (
    harness: Effect.Success<ReturnType<typeof makeHarness>>,
  ) => Effect.Effect<unknown, ServerSettingsError>;
  readonly project?: boolean;
}> = [
  { name: "removed", change: ({ save }) => save({ mcpServers: { logs: null } }) },
  {
    name: "renamed",
    change: ({ save, url }) => save({ mcpServers: { logs: null, journal: http(url) } }),
  },
  {
    name: "moved to another address",
    change: ({ save, url }) => save({ mcpServers: { logs: http(`${url}/v2`) } }),
  },
  {
    name: "turned into a command",
    change: ({ save }) =>
      save({
        mcpServers: {
          logs: { enabled: true, transport: { type: "stdio", command: "logs", args: [], env: [] } },
        },
      }),
  },
  {
    name: "removed from a project",
    project: true,
    change: ({ save }) => save({ removeProjectMcpServer: { projectId, name: "logs" } }),
  },
  {
    name: "moved within a project",
    project: true,
    change: ({ save, url }) =>
      save({ setProjectMcpServer: { projectId, name: "logs", server: http(`${url}/v2`) } }),
  },
  {
    name: "gone from a whole project save",
    project: true,
    change: ({ settings }) =>
      settings.updateProjectSettingsOverrides(projectId, () => ({ mcpServers: {} })),
  },
];
it.live.each(removals)("forgets the sign-in of a server $name", ({ change, project }) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({}, (base) =>
      project === true ? {} : { logs: http(`${base}/mcp`) },
    );
    const {
      gateway,
      holds,
      save,
      savedTokens,
      settings,
      signedOut,
      signIn,
      signInFromSettings,
      url,
    } = harness;
    if (project === true) {
      yield* save({ setProjectMcpServer: { projectId, name: "logs", server: http(url) } });
    }
    const scope = project === true ? projectId : undefined;
    yield* signInFromSettings("logs", scope);
    assert.isTrue(yield* holds(url, scope));
    yield* harness.route;
    const relay = yield* gateway.upstream(
      { thread: { threadId, providerSessionId: "credential" } } as never,
      "logs",
    );
    assert.isTrue(yield* relay!.active);
    assert.isTrue(yield* savedTokens);
    yield* save({ dismissedMcpSignIns: ["logs", "other"] });

    // Only the save: no client signs out first.
    yield* change(harness);
    assert.equal(yield* Queue.take(signedOut), "logs");
    yield* relay!.ended;
    assert.isFalse(yield* holds(url, scope));
    assert.isFalse(yield* savedTokens);
    // The next server of this name asks for its sign-in again.
    assert.deepEqual((yield* settings.getSettings).dismissedMcpSignIns, ["other"]);
    // A client that signs out for the removal itself finds it done.
    yield* signIn.gatewaySignOut({ server: "logs", removingFrom: scope ?? null });
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("signs one project's own server out without touching the environment's same one", () =>
  Effect.gen(function* () {
    const { holds, save, signedOut, signIn, signInFromSettings, url } = yield* makeHarness();
    yield* save({
      setProjectMcpServer: { projectId: otherProject, name: "logs", server: http(url) },
    });
    yield* signInFromSettings();
    yield* signInFromSettings("logs", otherProject);
    yield* signIn.gatewaySignOut({ server: "logs", projectId: otherProject });
    assert.equal(yield* Queue.take(signedOut), "logs");
    assert.isFalse(yield* holds(url, otherProject));
    assert.isTrue(yield* holds(url));

    yield* signInFromSettings("logs", otherProject);
    yield* save({ mcpServers: { logs: null } });
    assert.equal(yield* Queue.take(signedOut), "logs");
    assert.isFalse(yield* holds(url));
    assert.isTrue(yield* holds(url, otherProject));
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("forgets a sign-in when settings give the server another client", () =>
  Effect.gen(function* () {
    const { holds, save, signedOut, signInFromSettings, url } = yield* makeHarness();
    yield* signInFromSettings();
    yield* save({ mcpServers: { logs: http(url, { oauth: { clientId: "registered" } }) } });
    assert.equal(yield* Queue.take(signedOut), "logs");
    assert.isFalse(yield* holds(url));
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("keeps the sign-in of a server put back before its removal was handled", () =>
  Effect.gen(function* () {
    const { gateway, holds, route, save, signedOut, signInFromSettings, url } = yield* makeHarness({
      slowCleanup: true,
    });
    yield* signInFromSettings();
    yield* route;
    const relay = yield* gateway.upstream(
      { thread: { threadId, providerSessionId: "credential" } } as never,
      "logs",
    );
    yield* save({ mcpServers: { logs: null } });
    yield* save({ mcpServers: { logs: http(url) } });
    assert.equal(yield* Queue.take(signedOut), "logs");
    assert.isTrue(yield* holds(url));
    assert.isTrue(yield* relay!.active);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("an unrelated save and a switch keep the sign-in", () =>
  Effect.gen(function* () {
    const { holds, save, signedOut, signInFromSettings, status, url } = yield* makeHarness();
    yield* signInFromSettings();
    yield* save({ threadTitleInstructions: "Short." });
    yield* save({
      mcpServers: { logs: { ...http(url), enabled: false }, last: http(`${url}/last`) },
    });
    yield* save({ mcpServers: { last: null } });
    assert.equal(yield* Queue.take(signedOut), "last");
    assert.isTrue(yield* holds(url));
    // Still listed as signed in, so it can be signed out of.
    assert.equal(yield* status(), "signed-in");
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("finds icons only for the servers a session can get there", () => {
  const environment: Record<string, string> = { SHELL: "/bin/false", KEY: "expanded-secret" };
  return Effect.gen(function* () {
    const icons: Array<string> = [];
    const { save, signIn, upstream } = yield* makeHarness({ icons }, (base) => ({
      logs: http(`${base}/mcp`),
      off: { ...http(`${base}/off`), enabled: false },
      local: {
        enabled: true,
        transport: { type: "stdio", command: "tracker", args: [], env: [] },
      },
      plain: http("http://192.168.1.20/mcp"),
      variable: http(`${base}/${"${KEY}"}/mcp`),
    }));
    yield* save({
      setProjectMcpServer: { projectId, name: "mail", server: http("https://mail.example/mcp") },
    });
    const found = yield* signIn.serverIcons({});
    assert.deepEqual(Object.keys(found.icons), ["logs"]);
    assert.deepEqual(icons, [`${upstream.base}/mcp`]);
    icons.length = 0;
    const inProject = signIn
      .serverIcons({ projectId })
      .pipe(Effect.map((answer) => Object.keys(answer.icons)));
    assert.deepEqual(yield* inProject, ["logs", "mail"]);

    // The project's switches decide there, either way.
    icons.length = 0;
    yield* save({
      setProjectMcpServer: { projectId, name: "logs", server: { enabled: false } },
    });
    yield* save({ setProjectMcpServer: { projectId, name: "off", server: { enabled: true } } });
    assert.deepEqual(yield* inProject, ["mail", "off"]);
    assert.deepEqual(icons, ["https://mail.example/mcp", `${upstream.base}/off`]);

    // Its own server of the same name replaces the environment's.
    icons.length = 0;
    yield* save({
      setProjectMcpServer: { projectId, name: "logs", server: http("https://shop.example/mcp") },
    });
    assert.deepEqual(yield* inProject, ["logs", "mail", "off"]);
    assert.notInclude(icons, `${upstream.base}/mcp`);
    assert.equal(upstream.hits.length, 0);
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provide(nodeLayer),
  );
});

it.live("contacts no server for an icon under a policy without the gateway", () =>
  Effect.gen(function* () {
    const icons: Array<string> = [];
    const { signIn } = yield* makeHarness({ icons, policy: gatewayOff });
    assert.deepEqual(yield* signIn.serverIcons({}), { icons: {} });
    assert.deepEqual(icons, []);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("asks a server once however often it is listed", () =>
  Effect.gen(function* () {
    const { signIn, upstream } = yield* makeHarness();
    yield* Effect.all([signIn.gatewayServers({}), signIn.gatewayServers({})], {
      concurrency: "unbounded",
    });
    const asked = upstream.discoveries();
    assert.isAbove(asked, 0);
    yield* signIn.gatewayServers({});
    assert.equal(upstream.discoveries(), asked);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

/** The list alone, over a scripted status check. */
const listHarness = Effect.fnUntraced(function* (
  names: ReadonlyArray<string>,
  status: McpClientOAuth.McpClientOAuth["Service"]["status"],
) {
  const services = yield* Layer.build(
    McpSignIn.layer.pipe(
      Layer.provide([
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(McpGateway.McpGateway)({}),
        Layer.mock(McpClientOAuth.McpClientOAuth)({
          holdsToken: () => Effect.succeed(false),
          status,
        }),
        ServerSettings.layerTest({
          mcpServers: Object.fromEntries(
            names.map((name) => [name, http(`https://${name}.example/mcp`)]),
          ),
        }),
      ]),
    ),
  );
  return Context.get(services, McpSignIn.McpSignIn);
});

it.effect("lists servers that never answer after one wait, asking a few at a time", () =>
  Effect.gen(function* () {
    let running = 0;
    let most = 0;
    let asked = 0;
    const full = yield* Deferred.make<void>();
    const names = Array.from({ length: 9 }, (_, index) => `slow-${index}`);
    const signIn = yield* listHarness(names, () =>
      Effect.gen(function* () {
        asked += 1;
        running += 1;
        most = Math.max(most, running);
        if (running === 4) yield* Deferred.succeed(full, undefined);
        return yield* Effect.never;
      }).pipe(Effect.onExit(() => Effect.sync(() => (running -= 1)))),
    );
    const listing = yield* signIn.gatewayServers({}).pipe(Effect.forkChild);
    yield* Deferred.await(full);
    yield* TestClock.adjust("10 seconds");
    const { servers } = yield* Fiber.join(listing);
    assert.deepEqual([...new Set(servers.map(({ signIn: state }) => state))], ["unreachable"]);
    assert.equal(most, 4);
    // One that just didn't answer isn't asked again at once.
    const before = asked;
    const again = yield* signIn.gatewayServers({}).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(again);
    assert.isAtMost(asked, names.length);
    assert.isAtLeast(asked, before);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.effect("a caller that leaves doesn't end the check others wait for", () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<"signedOut">();
    const started = yield* Deferred.make<void>();
    let asked = 0;
    const signIn = yield* listHarness(["logs"], () =>
      Effect.sync(() => (asked += 1)).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(answer)),
      ),
    );
    const first = yield* signIn.gatewayServers({}).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(first);
    yield* Deferred.succeed(answer, "signedOut");
    assert.equal((yield* signIn.gatewayServers({})).servers[0]?.signIn, "signed-out");
    assert.equal(asked, 1);
    // A later visit asks again.
    yield* TestClock.adjust("61 seconds");
    yield* signIn.gatewayServers({});
    assert.equal(asked, 2);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live("keeps every credential out of answers, errors, logs and spans", () => {
  const recorded: Array<string> = [];
  const record = (...values: ReadonlyArray<unknown>) => {
    recorded.push(NodeUtil.inspect(values, { depth: 12, maxStringLength: null }));
  };
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        record(span.name, [...span.attributes], span.events, exit._tag === "Failure" && exit.cause);
        end(endTime, exit);
      };
      return span;
    },
  });
  const layer = Layer.merge(
    Logger.layer([Logger.make(({ message, cause }) => record(message, cause))], {
      mergeWithExisting: false,
    }),
    Layer.succeed(Tracer.Tracer, tracer),
  );
  return Effect.gen(function* () {
    const { save, signedOut, signIn } = yield* makeHarness({ layer }, (base) => ({
      logs: http(`${base}/mcp`, {
        headers: [{ name: "X-Key", value: "header-secret", sensitive: true }],
        oauth: {
          clientId: "registered",
          clientSecret: { value: "client-secret", sensitive: true },
        },
      }),
    }));
    const { authorizationUrl } = yield* signIn.start(card, mine);
    const callbackUrl = approve(authorizationUrl!);
    const wrong = new URL(callbackUrl);
    wrong.searchParams.set("state", "guessed-state");
    record(
      yield* signIn.complete({ ...card, callbackUrl: wrong.toString() }, mine).pipe(Effect.flip),
    );
    record(yield* signIn.complete({ ...card, callbackUrl }, mine));
    record(yield* signIn.complete({ ...card, callbackUrl }, mine).pipe(Effect.flip));
    record(yield* signIn.gatewayServers({}));
    yield* save({ mcpServers: { logs: null } });
    yield* Queue.take(signedOut);
    record(yield* signIn.gatewayServers({}));

    const all = recorded.join("\n");
    assert.include(all, "McpSignIn.complete");
    const state = new URL(callbackUrl).searchParams.get("state")!;
    for (const secret of [
      ...UPSTREAM_SECRETS,
      "header-secret",
      "client-secret",
      "guessed-state",
      state,
    ]) {
      assert.notInclude(all, secret);
    }
  }).pipe(Effect.withTracer(tracer), Effect.scoped, Effect.provide(nodeLayer));
});
