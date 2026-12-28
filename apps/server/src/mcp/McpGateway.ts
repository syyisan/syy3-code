// Agents reach the HTTP MCP servers T3 signed in to through T3's own endpoint,
// /mcp/up/<name>. Provider config holds only that URL and the session's T3 bearer; T3 adds
// the upstream's token on the last hop (McpGatewayHttp).
import type {
  McpHttpTransport,
  ProviderInstanceId,
  ResolvedMcpServer,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { signInIdentity } from "./configuredMcpServers.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { agentTools } from "./resolveAgentTools.ts";
import { StdioRoutes } from "./StdioMcp.ts";

export const MCP_GATEWAY_PATH_PREFIX = "/mcp/up/";

export interface McpGatewayUpstream extends ResolvedMcpServer {
  readonly transport: McpHttpTransport;
}

interface ThreadBinding {
  /** The provider session credential the routed URLs were issued with. */
  readonly credentialId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** Command servers the session's adapter starts on first use, by route id. */
  readonly stdio: StdioRoutes;
  /** HTTP servers the gateway may sign in to, as configured, secrets materialized. */
  readonly candidates: ReadonlyMap<string, McpGatewayUpstream>;
  /** The subset the session was pointed at the gateway for. */
  readonly routed: ReadonlySet<string>;
  /** Routed servers T3 holds no usable sign-in for, as the relay last found. */
  readonly signInRequired: Set<string>;
  /** Per routed server, the sign-in (`McpClientOAuth.signInCount`) the last routing found. */
  readonly signIns: Map<string, number>;
  /** Upstream MCP session ids each routed server issued to this credential. */
  readonly sessions: Map<string, Set<string>>;
  /** Per server, what its open relays wait on; ended and removed when they must stop. */
  readonly relays: Map<string, Deferred.Deferred<void>>;
}

export interface McpGatewayRouteInput {
  /** False when policy or the thread's origin rules the gateway out. */
  readonly enabled: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly credentialId: string;
  /** T3's own MCP endpoint, `…/mcp`, as the session reaches it. */
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly tools: McpProviderSessionTools;
}

export interface McpGatewayRoute {
  readonly upstream: McpGatewayUpstream;
  /** Completes when the route stops being authorized: revoked, replaced, or settings changed. */
  readonly ended: Effect.Effect<void>;
  /** False once `ended` has completed. */
  readonly active: Effect.Effect<boolean>;
  readonly ownsSession: (sessionId: string) => boolean;
  readonly claimSession: (sessionId: string) => void;
  readonly dropSession: (sessionId: string) => void;
  /** Records whether the upstream needs T3 to sign it in again. */
  readonly setSignInRequired: (required: boolean) => void;
}

export class McpGateway extends Context.Service<
  McpGateway,
  {
    /**
     * Records the thread's upstreams and returns its tools with every server T3 holds a sign-in
     * for pointed at the gateway. Not enabled, the tools come back unchanged.
     */
    readonly route: (input: McpGatewayRouteInput) => Effect.Effect<McpProviderSessionTools>;
    /** Command servers join once their adapter knows what environment the agent gives them. */
    readonly stdio: (
      threadId: ThreadId,
      credentialId: string,
    ) => Effect.Effect<StdioRoutes | undefined>;
    /** The route a session credential holds to a server; undefined refuses the request. */
    readonly upstream: (
      scope: McpThreadInvocationScope,
      name: string,
    ) => Effect.Effect<McpGatewayRoute | undefined>;
    /** Whether the thread's session was pointed at the gateway for this server. */
    readonly routes: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    /** Whether the thread's routed server waits on a T3 sign-in. */
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    /**
     * The servers the thread's session was pointed at the gateway for, sorted. One signed in to
     * while this process ran is `name#count`, so a new sign-in reads as a change: an agent that
     * failed to connect at its start only tries again in a reopened session.
     */
    readonly routed: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    /** The servers it would be pointed at the gateway for if it were prepared now, as `routed`. */
    readonly routable: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    /**
     * Stops the idle commands of sessions whose credential expired. Their routes stay, since a turn
     * revives the credential and the next call then starts the command again.
     */
    readonly stopCommands: (credentialIds: ReadonlySet<string>) => Effect.Effect<void>;
    /** Ends open relays and stops commands the thread's settings no longer allow; others keep running. */
    readonly policyChanged: (
      settings: ServerSettings,
    ) => Effect.Effect<void, never, ProjectionStore.ProjectionStoreV2>;
    /** As `policyChanged`, for one thread whose own switches or origin may have changed. */
    readonly threadChanged: (
      threadId: ThreadId,
      settings: Effect.Effect<ServerSettings | null>,
    ) => Effect.Effect<void, never, ProjectionStore.ProjectionStoreV2>;
    /**
     * Ends open relays to one server, such as after T3 signs out of it. A project's own server of
     * the same name keeps its relays.
     */
    readonly serverChanged: (server: ResolvedMcpServer) => Effect.Effect<void>;
  }
>()("t3/mcp/McpGateway") {}

const asUpstream = (server: ResolvedMcpServer): McpGatewayUpstream | undefined =>
  server.transport.type === "http" && parseCredentialDestination(server.transport.url) !== undefined
    ? { ...server, transport: server.transport }
    : undefined;

const signInLabel = (name: string, count: number) => (count === 0 ? name : `${name}#${count}`);

/**
 * With the gateway on, every server the provider keeps for itself still loses a client secret
 * from settings: T3 alone decides where that may be sent, whatever the address or sign-in state.
 */
const withoutConfiguredSecret = (server: ResolvedMcpServer): ResolvedMcpServer => {
  const { name, transport } = server;
  // Its route is compared with settings later, which takes the project and the configured form.
  if (transport.type === "stdio") return server;
  if (transport.oauth?.clientSecret === undefined) {
    return { name, transport };
  }
  const { clientSecret: _secret, ...publicClient } = transport.oauth;
  return { name, transport: { ...transport, oauth: publicClient } };
};

const make = Effect.gen(function* () {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  // Read and changed only in synchronous steps, so a relay is either found by the change that
  // ends it or opened against what replaced it.
  const bindings = new Map<ThreadId, ThreadBinding>();

  const endRelay = (binding: ThreadBinding, name: string) => {
    const relay = binding.relays.get(name);
    if (relay === undefined) return;
    binding.relays.delete(name);
    Deferred.doneUnsafe(relay, Effect.void);
  };

  const remove = (threadId: ThreadId) => {
    const binding = bindings.get(threadId);
    if (binding === undefined) return;
    bindings.delete(threadId);
    for (const name of binding.relays.keys()) endRelay(binding, name);
    binding.stdio.closeWhere(() => true);
  };

  const route = Effect.fn("McpGateway.route")(function* (input: McpGatewayRouteInput) {
    if (!input.enabled) {
      remove(input.threadId);
      return input.tools;
    }
    const candidates = new Map<string, McpGatewayUpstream>();
    const routed = new Set<string>();
    const signIns = new Map<string, number>();
    const servers: Array<ResolvedMcpServer> = [];
    for (const server of input.tools.servers) {
      const upstream = asUpstream(server);
      if (upstream !== undefined) candidates.set(server.name, upstream);
      if (upstream === undefined || !(yield* oauth.holdsToken(server))) {
        servers.push(withoutConfiguredSecret(server));
        continue;
      }
      routed.add(server.name);
      signIns.set(server.name, yield* oauth.signInCount(server));
      servers.push({
        name: server.name,
        transport: {
          type: "http",
          url: `${input.endpoint}/up/${server.name}`,
          headers: [{ name: "Authorization", value: input.authorizationHeader, sensitive: true }],
        },
      });
    }
    const previous = bindings.get(input.threadId);
    const sameSession =
      previous?.credentialId === input.credentialId &&
      previous.providerInstanceId === input.providerInstanceId;
    if (!sameSession || !sameUpstreams(previous, candidates, routed)) {
      if (sameSession) for (const name of previous.relays.keys()) endRelay(previous, name);
      else remove(input.threadId);
      bindings.set(input.threadId, {
        credentialId: input.credentialId,
        providerInstanceId: input.providerInstanceId,
        // An HTTP sign-in can change mid-session, while the agent still holds its command URLs.
        stdio: sameSession ? previous.stdio : new StdioRoutes(),
        candidates,
        routed,
        signInRequired: new Set(),
        signIns,
        sessions: new Map(),
        relays: new Map(),
      });
    } else {
      for (const [name, count] of signIns) previous.signIns.set(name, count);
    }
    return agentTools(servers, input.tools.disabledSkills, input.tools.disabledAgentMcpServers);
  });

  const upstream = Effect.fn("McpGateway.upstream")(
    (scope: McpThreadInvocationScope, name: string) =>
      Effect.sync((): McpGatewayRoute | undefined => {
        const binding = bindings.get(scope.thread.threadId);
        // A credential the thread has since replaced reaches nothing, even while it still resolves.
        if (binding?.credentialId !== scope.thread.providerSessionId) return undefined;
        const target = binding.routed.has(name) ? binding.candidates.get(name) : undefined;
        if (target === undefined) return undefined;
        const relay = binding.relays.get(name) ?? Deferred.makeUnsafe<void>();
        binding.relays.set(name, relay);
        const sessions = binding.sessions.get(name) ?? new Set<string>();
        binding.sessions.set(name, sessions);
        return {
          upstream: target,
          ended: Deferred.await(relay),
          active: Deferred.isDone(relay).pipe(Effect.map((done) => !done)),
          ownsSession: (sessionId) => sessions.has(sessionId),
          claimSession: (sessionId) => void sessions.add(sessionId),
          dropSession: (sessionId) => void sessions.delete(sessionId),
          setSignInRequired: (required) =>
            void (required
              ? binding.signInRequired.add(name)
              : binding.signInRequired.delete(name)),
        };
      }),
  );

  const endRefusedRelays = Effect.fn("McpGateway.endRefusedRelays")(function* (
    threadId: ThreadId,
    binding: ThreadBinding,
    settings: ServerSettings | null,
  ) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    for (const name of binding.relays.keys()) {
      const target = binding.candidates.get(name);
      if (
        target === undefined ||
        settings === null ||
        !gatewayStillAllows(settings, thread, target)
      ) {
        endRelay(binding, name);
      }
    }
    if (thread === null || settings === null) {
      // Stop current work. Each new request checks the thread and settings again.
      for (const command of binding.stdio.values()) yield* command.reset;
      return;
    }
    binding.stdio.closeWhere((command) => !gatewayStillAllows(settings, thread, command));
  });

  const policyChanged = Effect.fn("McpGateway.policyChanged")(function* (settings: ServerSettings) {
    for (const [threadId, binding] of bindings) {
      if (binding.relays.size > 0 || binding.stdio.size > 0)
        yield* endRefusedRelays(threadId, binding, settings);
    }
  });

  // Untraced: it runs on every thread change, and almost always finds no relay.
  const threadChanged = Effect.fnUntraced(function* (
    threadId: ThreadId,
    settings: Effect.Effect<ServerSettings | null>,
  ) {
    const binding = bindings.get(threadId);
    if (binding === undefined || (binding.relays.size === 0 && binding.stdio.size === 0)) return;
    yield* endRefusedRelays(threadId, binding, yield* settings);
  });

  return McpGateway.of({
    route,
    stdio: Effect.fn("McpGateway.stdio")((threadId, credentialId) =>
      Effect.sync(() => {
        const binding = bindings.get(threadId);
        return binding?.credentialId === credentialId ? binding.stdio : undefined;
      }),
    ),
    upstream,
    routed: Effect.fn("McpGateway.routed")((threadId) =>
      Effect.sync(() => {
        const binding = bindings.get(threadId);
        return [...(binding?.routed ?? [])]
          .map((name) => signInLabel(name, binding?.signIns.get(name) ?? 0))
          .toSorted();
      }),
    ),
    routable: Effect.fn("McpGateway.routable")(function* (threadId: ThreadId) {
      const held: Array<string> = [];
      for (const candidate of bindings.get(threadId)?.candidates.values() ?? []) {
        if (yield* oauth.holdsToken(candidate)) {
          held.push(signInLabel(candidate.name, yield* oauth.signInCount(candidate)));
        }
      }
      return held.toSorted();
    }),
    forgetThread: Effect.fn("McpGateway.forgetThread")((threadId) =>
      Effect.sync(() => remove(threadId)),
    ),
    revokeCredential: Effect.fn("McpGateway.revokeCredential")((credentialId) =>
      Effect.sync(() => {
        for (const [threadId, binding] of bindings) {
          if (binding.credentialId === credentialId) remove(threadId);
        }
      }),
    ),
    stopCommands: Effect.fn("McpGateway.stopCommands")((credentialIds) =>
      Effect.sync(() => {
        for (const { credentialId, stdio } of bindings.values()) {
          if (credentialIds.has(credentialId)) for (const command of stdio.values()) command.stop();
        }
      }),
    ),
    routes: Effect.fn("McpGateway.routes")((threadId, name) =>
      Effect.sync(() => bindings.get(threadId)?.routed.has(name) === true),
    ),
    signInRequired: Effect.fn("McpGateway.signInRequired")((threadId, name) =>
      Effect.sync(() => {
        const binding = bindings.get(threadId);
        return binding?.routed.has(name) === true && binding.signInRequired.has(name);
      }),
    ),
    policyChanged,
    threadChanged,
    serverChanged: Effect.fn("McpGateway.serverChanged")((server) =>
      Effect.sync(() => {
        for (const binding of bindings.values()) {
          const candidate = binding.candidates.get(server.name);
          if (candidate !== undefined && signInIdentity(candidate) === signInIdentity(server)) {
            endRelay(binding, server.name);
          }
        }
      }),
    ),
  });
});

function sameUpstreams(
  binding: ThreadBinding,
  candidates: ReadonlyMap<string, McpGatewayUpstream>,
  routed: ReadonlySet<string>,
) {
  if (binding.routed.size !== routed.size || binding.candidates.size !== candidates.size) {
    return false;
  }
  for (const name of routed) if (!binding.routed.has(name)) return false;
  for (const [name, upstream] of candidates) {
    const known = binding.candidates.get(name);
    if (known === undefined || JSON.stringify(known) !== JSON.stringify(upstream)) return false;
  }
  return true;
}

export const layer = Layer.effect(McpGateway, make);
