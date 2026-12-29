import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  linkOriginIsFenced,
  managedCapabilityDenial,
  type McpGatewayServer,
  type McpGatewayServerInput,
  type McpGatewayServers,
  type McpGatewayServersInput,
  type McpGatewaySignInCompleteInput,
  type McpGatewaySignInStartResult,
  type McpGatewaySignOutInput,
  type McpGatewayUnavailableReason,
  type McpServerIcons as McpServerIconsResult,
  mcpServerTransportSummary,
  ProviderMcpSignInError,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  type ResolvedMcpServer,
  type AuthSessionId,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  configuredMcpServers,
  expandMcpServers,
  hasVariableAddress,
  signInIdentity,
  variableAddressDetail,
} from "../mcp/configuredMcpServers.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import { gatewayServesThread } from "../mcp/mcpGatewayPolicy.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * Signs MCP servers in. Only the signed-in client session that started one, from the same place,
 * can complete it; a reconnect keeps its session. A thread's own sign-in goes through the agent session that reported it,
 * and the agent keeps the credential, unless T3 is the one who signs that server in for its MCP
 * gateway. This never starts a session.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
      session: AuthSessionId,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
      session: AuthSessionId,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /** The environment's servers as the gateway sees them, or one project's own. No secrets. */
    readonly gatewayServers: (
      input: McpGatewayServersInput,
    ) => Effect.Effect<McpGatewayServers, ServerSettingsError>;
    /** The icons of the servers a session there gets, so `gatewayServers` never waits for one. */
    readonly serverIcons: (
      input: McpGatewayServersInput,
    ) => Effect.Effect<McpServerIconsResult, ServerSettingsError>;
    /** T3's own sign-in to a configured server, outside any thread. */
    readonly gatewaySignInStart: (
      input: McpGatewayServerInput,
      session: AuthSessionId,
    ) => Effect.Effect<McpGatewaySignInStartResult, ProviderMcpSignInError>;
    readonly gatewaySignInComplete: (
      input: McpGatewaySignInCompleteInput,
      session: AuthSessionId,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /** Forgets T3's sign-in; agents routed to the server are asked to sign in again. */
    readonly gatewaySignOut: (
      input: McpGatewaySignOutInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
  }
>()("t3/mcpApps/McpSignIn") {}

/** How long a list waits for servers to say whether they take a sign-in. */
const STATUS_WAIT = "10 seconds";
const STATUS_CONCURRENCY = 4;
const STATUS_TTL_MS = 60_000;
/** One that didn't answer is asked again sooner. */
const UNREACHABLE_TTL_MS = 15_000;

type ServerStatus = Effect.Success<ReturnType<McpClientOAuth.McpClientOAuth["Service"]["status"]>>;

interface StatusCheck {
  readonly result: Deferred.Deferred<ServerStatus>;
  /** Unset while the check runs. */
  expiresAt?: number;
}

const isSignInError = Schema.is(ProviderMcpSignInError);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Absent together in embeddings without T3's MCP endpoint, where agents sign in on their own.
  const signIns = Option.all({
    gateway: yield* Effect.serviceOption(McpGateway.McpGateway),
    oauth: yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth),
    settings: yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    spawner: yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  });
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const layerScope = yield* Effect.scope;

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });
  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");
  const startAgain = (server: string) => fail(server, `Start the sign-in to ${server} again.`);
  const signedInNow = DateTime.now.pipe(
    Effect.map((now) => ({ signedInAt: DateTime.formatIso(now) })),
  );

  /**
   * A signed-in server no longer counts as failed, and its notice comes back on, so a later lapse
   * in the sign-in is announced again.
   */
  const signedIn = Effect.fn("McpSignIn.signedIn")(
    function* (server: string, target: ProviderMcpSignInStartInput | McpGatewayServerInput) {
      if (Option.isSome(mcpSessions)) {
        yield* mcpSessions.value.clearStartupFailures(
          (failure) =>
            failure.name === server &&
            ("threadId" in target
              ? failure.signIn?.threadId === target.threadId &&
                failure.signIn.providerThreadId === target.providerThreadId
              : (failure.reason === undefined || failure.reason === "left-out") &&
                (target.projectId === undefined
                  ? failure.definedBy === "settings"
                  : failure.definedBy === "project" && failure.projectId === target.projectId)),
        );
      }
      if (Option.isNone(signIns)) return;
      const { settings } = signIns.value;
      const { dismissedMcpSignIns } = yield* settings.getSettings;
      if (!dismissedMcpSignIns.includes(server)) return;
      yield* settings.updateSettings({
        dismissedMcpSignIns: dismissedMcpSignIns.filter((name) => name !== server),
      });
    },
    Effect.ignoreCause({ log: true }),
  );

  const gatewayDenial = Option.isNone(signIns)
    ? undefined
    : managedCapabilityDenial(signIns.value.settings.managedPolicy, "mcpGateway");

  const expand = <Server extends ResolvedMcpServer>(servers: ReadonlyArray<Server>) =>
    Option.isNone(signIns)
      ? Effect.succeed<ReadonlyArray<Server | undefined>>(servers)
      : expandMcpServers(servers).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, signIns.value.spawner),
        );

  /**
   * Who runs each thread's sign-in, fixed when it starts, so completion can't switch owners. Each
   * start stores a new entry, so a completion clears only its own, never a newer attempt's.
   */
  const owners = new Map<
    string,
    { readonly owner: "t3" | "agent"; readonly session: AuthSessionId }
  >();
  const startLocks = yield* KeyedLock.make<string>();
  const ownerKey = (input: ProviderMcpSignInStartInput) =>
    `${input.threadId}\u0000${input.providerThreadId}\u0000${input.server}`;

  const resolve = Effect.fn("McpSignIn.resolve")(function* (input: ProviderMcpSignInStartInput) {
    const projection = yield* threadManagement.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    return {
      providerThread,
      mcpSignIn: runtime.mcpSignIn,
      withholdProjectConfig:
        projection.thread.linkOrigin !== undefined &&
        linkOriginIsFenced(projection.thread.linkOrigin),
    };
  });
  const resolveAgent = Effect.fn("McpSignIn.resolveAgent")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    const { mcpSignIn, ...thread } = yield* resolve(input);
    if (mcpSignIn === undefined) {
      return yield* fail(input.server, `This agent can't sign MCP servers in from ${APP_NAME}.`);
    }
    return { ...thread, mcpSignIn };
  });

  /**
   * The thread's server as configured now, when T3 may sign it in: no policy and no link's fence
   * in the way. A thread that can't be read may be fenced, so it gets none.
   */
  const threadTarget = Effect.fn("McpSignIn.threadTarget")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    if (Option.isNone(signIns) || gatewayDenial !== undefined) return undefined;
    const { gateway, oauth, settings } = signIns.value;
    const thread = yield* projections
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null || !gatewayServesThread(thread)) return undefined;
    const { servers } = resolveAgentTools(
      yield* settings.getSettings,
      thread.projectId,
      thread.toolOverrides,
    );
    const [server] = yield* expand(servers.filter(({ name }) => name === input.server));
    return server?.transport.type === "http" &&
      parseCredentialDestination(server.transport.url) !== undefined
      ? {
          server,
          oauth,
          hasOwnClient: server.transport.oauth !== undefined,
          routed: yield* gateway.routes(input.threadId, server.name),
        }
      : undefined;
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (input: ProviderMcpSignInStartInput, detail: string) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
        ? Effect.fail(stopped(input.server))
        : Effect.logWarning("mcp-sign-in.failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  /** Who may complete a sign-in T3 started: this session, from this thread or from settings. */
  const startedBy = (session: AuthSessionId, from: string) => `${session}\u0000${from}`;

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput, session: AuthSessionId) {
      const key = ownerKey(input);
      const target = yield* threadTarget(input);
      if (target !== undefined) {
        // The agent keeps signing in the servers it always did. T3 takes those it already relays
        // or signed in to, and those only it can: the agent never gets a client from settings,
        // and some agents have no sign-in at all.
        const relayed = target.routed || (yield* target.oauth.ownsSignIn(target.server));
        const agentCannot = resolve(input).pipe(
          Effect.map(({ mcpSignIn }) => mcpSignIn === undefined),
          Effect.orElseSucceed(() => false),
        );
        if (relayed || target.hasOwnClient || (yield* agentCannot)) {
          // Signed in since this session opened: its next message goes through the gateway.
          if (!target.routed && (yield* target.oauth.holdsToken(target.server))) {
            yield* signedIn(input.server, input);
            return { authorizationUrl: null, ...(yield* signedInNow) };
          }
          const started = yield* target.oauth
            .start(target.server, startedBy(session, key))
            .pipe(Effect.result);
          if (started._tag === "Success") {
            owners.set(key, { owner: "t3", session });
            return {
              authorizationUrl: started.success.authorizationUrl,
              signedInAt: null,
              byT3: true,
            };
          }
          // The agent may still manage a server only its configured client gave to T3, but not one
          // whose sign-in goes somewhere T3 refused.
          if (relayed || started.failure.untrusted === true || (yield* agentCannot)) {
            return yield* fail(input.server, started.failure.detail);
          }
        }
      }
      const { mcpSignIn, ...thread } = yield* resolveAgent(input);
      const { authorizationUrl } = yield* mcpSignIn.start({
        ...thread,
        server: input.server,
      });
      owners.set(key, { owner: "agent", session });
      if (authorizationUrl === null) yield* signedIn(input.server, input);
      return authorizationUrl === null
        ? { authorizationUrl, ...(yield* signedInNow) }
        : { authorizationUrl, signedInAt: null };
    },
    (effect, input) =>
      startLocks
        .withLock(ownerKey(input), effect)
        .pipe(Effect.catch(toSignInError(input, `Couldn't start the sign-in to ${input.server}.`))),
  );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput, session: AuthSessionId) {
      const key = ownerKey(input);
      const attempt = owners.get(key);
      if (attempt?.session !== session) return yield* startAgain(input.server);
      if (attempt.owner === "agent") {
        const { providerThread, mcpSignIn } = yield* resolveAgent(input);
        yield* mcpSignIn.complete({
          providerThread,
          server: input.server,
          callbackUrl: input.callbackUrl,
        });
        yield* signedIn(input.server, input);
        return yield* signedInNow;
      }
      const forgetAttempt = Effect.sync(() => {
        if (owners.get(key) === attempt) owners.delete(key);
      });
      // Settings, the policy or the thread may have changed since it started.
      const target = yield* threadTarget(input);
      if (target === undefined) {
        yield* forgetAttempt;
        return yield* startAgain(input.server);
      }
      // The next message reopens the session through the gateway (`McpGateway.routable`).
      yield* target.oauth
        .complete(target.server, input.callbackUrl, startedBy(session, key))
        .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
      yield* forgetAttempt;
      yield* signedIn(input.server, input);
      return yield* signedInNow;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't finish the sign-in to ${input.server}.`)),
      ),
  );

  const statusChecks = new Map<string, StatusCheck>();
  const statusPermits = yield* Semaphore.make(STATUS_CONCURRENCY);
  /**
   * What a server says about its sign-in. Anyone who may read the environment can ask, so callers
   * share one check per server and its answer for a while, and one that leaves doesn't stop it.
   */
  const checkStatus = Effect.fn("McpSignIn.checkStatus")(function* (
    oauth: McpClientOAuth.McpClientOAuth["Service"],
    server: ResolvedMcpServer,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, check] of statusChecks) {
      if (check.expiresAt !== undefined && check.expiresAt <= now) statusChecks.delete(key);
    }
    const key = signInIdentity(server);
    const known = statusChecks.get(key);
    if (known !== undefined) return yield* Deferred.await(known.result);
    const check: StatusCheck = { result: Deferred.makeUnsafe<ServerStatus>() };
    statusChecks.set(key, check);
    yield* oauth.status(server).pipe(
      Effect.timeoutOption(STATUS_WAIT),
      Effect.map(Option.getOrElse(() => "unreachable" as const)),
      Effect.catchCause(() => Effect.succeed("unreachable" as const)),
      statusPermits.withPermits(1),
      Effect.flatMap((status) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => {
            check.expiresAt =
              at +
              (status === "unreachable" || status === "untrustedCertificate"
                ? UNREACHABLE_TTL_MS
                : STATUS_TTL_MS);
            return Deferred.succeed(check.result, status);
          }),
        ),
      ),
      Effect.forkIn(layerScope),
    );
    return yield* Deferred.await(check.result);
  });

  const unavailableReason = (
    server: ResolvedMcpServer | undefined,
    switchedOn: boolean,
  ): McpGatewayUnavailableReason | undefined =>
    server?.transport.type === "stdio"
      ? "runs-locally"
      : !switchedOn
        ? "turned-off"
        : server?.transport.type !== "http" ||
            hasVariableAddress(server) ||
            parseCredentialDestination(server.transport.url) === undefined
          ? "insecure-address"
          : gatewayDenial === undefined
            ? undefined
            : "labs-off";

  /** One scope's own servers, with whether a session gets each and how it expands. */
  const scopeServers = Effect.fn("McpSignIn.scopeServers")(function* ({
    projectId,
  }: McpGatewayServersInput) {
    if (Option.isNone(signIns)) return [];
    const settings = yield* signIns.value.settings.getSettings;
    const switchedOn = new Set(
      resolveAgentTools(settings, projectId ?? null).servers.map(({ name }) => name),
    );
    const configured = configuredMcpServers(settings, projectId ?? null);
    const expanded = yield* expand(configured);
    return configured.map((saved, index) => {
      const server = saved.transport.type === "stdio" ? saved : expanded[index];
      return {
        saved,
        server,
        unavailable: unavailableReason(server, switchedOn.has(saved.name)),
      };
    });
  });

  const gatewayServers = Effect.fn("McpSignIn.gatewayServers")(function* (
    input: McpGatewayServersInput,
  ) {
    const configured = yield* scopeServers(input);
    const servers = yield* Effect.forEach(
      configured,
      ({ saved, server, unavailable }) =>
        Effect.gen(function* (): Effect.fn.Return<McpGatewayServer> {
          const row = {
            name: saved.name,
            // From the saved config: an expanded one can hold a variable's secret value.
            summary: mcpServerTransportSummary(saved.transport),
            ...(unavailable === undefined ? {} : { unavailable }),
          };
          if (Option.isNone(signIns) || server?.transport.type !== "http") {
            return { ...row, signIn: "no-sign-in" };
          }
          const { oauth } = signIns.value;
          // A sign-in T3 holds shows through an outage or a switch, so it can be signed out of.
          if (yield* oauth.holdsToken(server)) return { ...row, signIn: "signed-in" };
          if (unavailable !== undefined) return { ...row, signIn: "no-sign-in" };
          const status = yield* checkStatus(oauth, server).pipe(
            Effect.timeoutOption(STATUS_WAIT),
            Effect.map(Option.getOrElse(() => "unreachable" as const)),
          );
          switch (status) {
            case "signedIn":
            case "signedOut":
              return { ...row, signIn: "signed-out" };
            case "untrustedCertificate":
              return {
                ...row,
                signIn: "unreachable",
                unreachableReason: "untrusted-certificate",
              };
            case "unreachable":
              return { ...row, signIn: "unreachable" };
            default:
              return { ...row, signIn: "no-sign-in" };
          }
        }),
      { concurrency: "unbounded" },
    );
    return {
      enabled: Option.isSome(signIns) && gatewayDenial === undefined,
      servers,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    };
  });

  const serverIcons = Effect.fn("McpSignIn.serverIcons")(function* ({
    projectId,
  }: McpGatewayServersInput) {
    if (Option.isNone(icons) || Option.isNone(signIns)) return { icons: {} };
    const settings = yield* signIns.value.settings.getSettings;
    // What a session there gets, so a project's switches count, not only its own servers.
    const servers = yield* expand(
      resolveAgentTools(settings, projectId ?? null).servers.filter(
        ({ transport }) => transport.type === "http",
      ),
    );
    const found = yield* Effect.forEach(
      servers,
      (server) =>
        server?.transport.type !== "http" || unavailableReason(server, true) !== undefined
          ? Effect.succeed([])
          : icons.value
              .iconFor(server.transport.url)
              .pipe(
                Effect.map((icon) => (icon === undefined ? [] : [[server.name, icon] as const])),
              ),
      { concurrency: "unbounded" },
    );
    return { icons: Object.fromEntries(found.flat()) };
  });

  const unreadableSettings = (server: string) =>
    fail(server, "Couldn't read this environment's settings.");
  const notConfigured = ({ server, projectId }: McpGatewayServerInput) =>
    fail(
      server,
      projectId === undefined
        ? `${server} isn't one of this environment's servers.`
        : `${server} isn't one of this project's servers.`,
    );

  /** A configured server T3 may sign in to right now. */
  const gatewayTarget = Effect.fn("McpSignIn.gatewayTarget")(function* (
    input: McpGatewayServerInput,
  ) {
    const name = input.server;
    if (gatewayDenial !== undefined) return yield* fail(name, gatewayDenial);
    const servers = yield* scopeServers(input).pipe(
      Effect.mapError(() => unreadableSettings(name)),
    );
    const found = servers.find(({ saved }) => saved.name === name);
    if (found === undefined || Option.isNone(signIns)) return yield* notConfigured(input);
    if (hasVariableAddress(found.saved)) return yield* fail(name, variableAddressDetail(name));
    if (found.server === undefined) {
      return yield* fail(name, `${name} uses an environment variable that isn't set.`);
    }
    if (found.unavailable !== undefined) {
      return yield* fail(name, `${APP_NAME} can't sign in to ${name}.`);
    }
    return { server: found.server, oauth: signIns.value.oauth };
  });

  const gatewaySignInStart = Effect.fn("McpSignIn.gatewaySignInStart")(function* (
    input: McpGatewayServerInput,
    session: AuthSessionId,
  ) {
    const { server, oauth } = yield* gatewayTarget(input);
    return yield* oauth
      .start(server, startedBy(session, "settings"))
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
  });

  const gatewaySignInComplete = Effect.fn("McpSignIn.gatewaySignInComplete")(function* (
    input: McpGatewaySignInCompleteInput,
    session: AuthSessionId,
  ) {
    const { server, oauth } = yield* gatewayTarget(input);
    yield* oauth
      .complete(server, input.callbackUrl, startedBy(session, "settings"))
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    yield* signedIn(input.server, input);
    return yield* signedInNow;
  });

  // A policy that turns the gateway off doesn't block it: every sign-in needs a way out.
  const gatewaySignOut = Effect.fn("McpSignIn.gatewaySignOut")(function* (
    input: McpGatewaySignOutInput,
  ) {
    if (Option.isNone(signIns)) return yield* notConfigured(input);
    const { gateway, oauth, settings } = signIns.value;
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => unreadableSettings(input.server)),
    );
    const { removingFrom } = input;
    const projectId = removingFrom === undefined ? (input.projectId ?? null) : removingFrom;
    const configured = configuredMcpServers(current, projectId).find(
      ({ name }) => name === input.server,
    );
    if (configured === undefined) {
      // Already removed, which signed it out (`McpSignInCleanup`).
      return removingFrom === undefined ? yield* notConfigured(input) : undefined;
    }
    yield* oauth
      .signOut(configured)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    // Open relays end, so each routed agent's next call finds no sign-in and asks for one.
    yield* gateway.serverChanged(configured);
  });

  return McpSignIn.of({
    start,
    complete,
    gatewayServers,
    serverIcons,
    gatewaySignInStart,
    gatewaySignInComplete,
    gatewaySignOut,
  });
});

export const layer = Layer.effect(McpSignIn, make);
