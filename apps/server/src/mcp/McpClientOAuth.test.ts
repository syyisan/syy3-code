// @effect-diagnostics nodeBuiltinImport:off - The fake OAuth server is a plain HTTP server the client reaches over a real socket.
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type McpServerOAuth,
  ProjectId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

interface TokenRequest {
  readonly grant: string;
  readonly basic: boolean;
  readonly secretInBody: boolean;
  readonly verifier: string | null;
  readonly redirectUri: string | null;
  readonly resource: string | null;
}

/**
 * An OAuth MCP server that registers clients itself; its first token expires in a minute.
 * Options point its resource at another authorization server or change what its metadata says.
 */
const oauthServer = (
  options: {
    readonly tokenEndpointBase?: string;
    readonly authorizationServer?: string;
    readonly issuer?: string;
    readonly basicOnly?: boolean;
    readonly tokenError?: string;
    readonly authorizationEndpoint?: string;
    /** Where the metadata lives: the usual well-knowns, only under an issuer's path (OpenID
     * Connect), or only in the challenge to an unauthenticated request. */
    readonly discovery?: "standard" | "oidc-appended" | "challenge";
    /** Metadata past the size T3 reads. */
    readonly oversizedMetadata?: boolean;
    /** The metadata promises an `iss` in each authorization response. */
    readonly namesIssuer?: boolean;
    /** The resource document names no resource, so it serves any path. */
    readonly unnamedResource?: boolean;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly base: string;
          readonly url: string;
          readonly grants: Array<string>;
          readonly tokenRequests: Array<TokenRequest>;
          readonly registrations: Array<string>;
          /** What the next refresh answers; a normal grant when unset. */
          refresh: { readonly status: number; readonly body: unknown } | undefined;
          /** A refresh with a set answer says it arrived, and sends it once released. */
          held: { readonly arrived: () => void; readonly release: Promise<void> } | undefined;
          readonly close: () => void;
        }>((resolve) => {
          const discovery = options.discovery ?? "standard";
          const grants: Array<string> = [];
          const tokenRequests: Array<TokenRequest> = [];
          const registrations: Array<string> = [];
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
              const json = (status: number, value: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(value));
              };
              const path = (request.url ?? "").split("?")[0] ?? "";
              const issuer =
                options.issuer ?? (discovery === "oidc-appended" ? `${base}/tenant` : base);
              const resourceDocument = {
                ...(options.unnamedResource ? {} : { resource: `${base}/mcp` }),
                authorization_servers: [options.authorizationServer ?? issuer],
              };
              if (path.startsWith("/.well-known/oauth-protected-resource")) {
                return discovery === "challenge" ? json(404, {}) : json(200, resourceDocument);
              }
              if (discovery === "challenge" && path === "/prm") return json(200, resourceDocument);
              if (discovery === "challenge" && path === "/mcp" && request.method === "GET") {
                response.writeHead(401, {
                  "www-authenticate": `Bearer resource_metadata="${base}/prm"`,
                });
                return response.end();
              }
              const metadataPath =
                discovery === "oidc-appended"
                  ? "/tenant/.well-known/openid-configuration"
                  : "/.well-known/oauth-authorization-server";
              if (path === metadataPath) {
                if (options.oversizedMetadata) {
                  response.writeHead(200, { "content-type": "application/json" });
                  return response.end(JSON.stringify({ issuer, padding: "x".repeat(1024 * 1024) }));
                }
                return json(200, {
                  issuer,
                  authorization_endpoint: options.authorizationEndpoint ?? `${base}/authorize`,
                  token_endpoint: `${options.tokenEndpointBase ?? base}/token`,
                  registration_endpoint: `${options.tokenEndpointBase ?? base}/register`,
                  ...(options.namesIssuer
                    ? { authorization_response_iss_parameter_supported: true }
                    : {}),
                  ...(options.basicOnly
                    ? { token_endpoint_auth_methods_supported: ["client_secret_basic"] }
                    : {}),
                });
              }
              if (path === "/register") {
                registrations.push(body);
                return json(201, { client_id: "registered" });
              }
              if (path === "/token") {
                const form = new URLSearchParams(body);
                grants.push(form.get("grant_type") ?? "");
                tokenRequests.push({
                  grant: form.get("grant_type") ?? "",
                  basic: (request.headers.authorization ?? "").startsWith("Basic "),
                  secretInBody: form.has("client_secret"),
                  verifier: form.get("code_verifier"),
                  redirectUri: form.get("redirect_uri"),
                  resource: form.get("resource"),
                });
                if (options.tokenError !== undefined) {
                  return json(400, { error: options.tokenError });
                }
                const refresh = mock.refresh;
                if (form.get("grant_type") === "refresh_token" && refresh !== undefined) {
                  const answer = () => json(refresh.status, refresh.body);
                  if (mock.held === undefined) return answer();
                  mock.held.arrived();
                  return void mock.held.release.then(answer);
                }
                return form.get("grant_type") === "refresh_token"
                  ? json(200, { access_token: "second", expires_in: 3600 })
                  : json(200, { access_token: "first", expires_in: 60, refresh_token: "r" });
              }
              return json(404, {});
            });
          });
          const mock = {
            base: "",
            url: "",
            grants,
            tokenRequests,
            registrations,
            refresh: undefined as { readonly status: number; readonly body: unknown } | undefined,
            held: undefined as
              | { readonly arrived: () => void; readonly release: Promise<void> }
              | undefined,
            close: () => server.close(),
          };
          server.listen(0, "127.0.0.1", () => {
            mock.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            mock.url = `${mock.base}/mcp`;
            resolve(mock);
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

const clientAuth = (requests: ReadonlyArray<TokenRequest>) =>
  requests.map(({ grant, basic, secretInBody }) => ({ grant, basic, secretInBody }));

const httpServer = (name: string, url: string): ResolvedMcpServer => ({
  name,
  transport: { type: "http", url, headers: [] },
});

/** Approves at the mock and returns the address the browser would land on. */
const approve = (authorizationUrl: string) => {
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  return callback;
};

/** Settings have `server`, which its background refresh asks for. */
const configure = Effect.fn("configure")(function* (server: ResolvedMcpServer) {
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({
    mcpServers: { [server.name]: { enabled: true, transport: server.transport } },
  });
});

const layer = McpClientOAuth.layer.pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("signs a server in, hands sessions its token and refreshes it before it expires", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "logs",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "signedOut");

    const { authorizationUrl } = yield* oauth.start(server);
    const approved = new URL(authorizationUrl);
    assert.strictEqual(approved.searchParams.get("client_id"), "registered");
    const callback = new URL(approved.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "c");
    callback.searchParams.set("state", approved.searchParams.get("state")!);
    // A pasted address from another sign-in, or another page with this state, is refused.
    const stale = yield* Effect.flip(oauth.complete(server, `${callback.origin}/?code=c&state=x`));
    assert.include(stale.detail, "isn't from this sign-in");
    const elsewhere = new URL(callback);
    elsewhere.pathname = "/elsewhere";
    const misrouted = yield* Effect.flip(oauth.complete(server, elsewhere.toString()));
    assert.include(misrouted.detail, "isn't from this sign-in");
    yield* oauth.complete(server, callback.toString());
    assert.strictEqual(yield* oauth.status(server), "signedIn");

    // The first token is inside the refresh margin, so reading it refreshes it once.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
    // A moved server needs its own sign-in: the token is bound to the URL it was granted for.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(moved));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("checks the issuer an authorization response names before sending its code", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    for (const namesIssuer of [false, true]) {
      const mock = yield* oauthServer({ namesIssuer });
      const server = httpServer(`named-${namesIssuer}`, mock.url);
      const callback = approve((yield* oauth.start(server)).authorizationUrl);
      const returning = (...issuers: ReadonlyArray<string>) => {
        const address = new URL(callback);
        for (const issuer of issuers) address.searchParams.append("iss", issuer);
        return oauth.complete(server, address.toString());
      };
      const wrong = [["https://issuer.example"], [""], [mock.base, "https://issuer.example"]];
      for (const issuers of namesIssuer ? [...wrong, []] : wrong) {
        const refused = yield* Effect.flip(returning(...issuers));
        assert.include(refused.detail, "isn't from the server");
      }
      assert.deepStrictEqual(mock.grants, []);
      yield* returning(mock.base);
      assert.deepStrictEqual(mock.grants, ["authorization_code"]);
      assert.isTrue(yield* oauth.holdsToken(server));
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a sign-in whose token endpoint is plain HTTP off this machine", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenEndpointBase: "http://attacker.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "leaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const error = yield* Effect.flip(oauth.start(server));
    assert.include(error.detail, "doesn't offer an OAuth sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a configured client secret only to the sign-in server settings trust", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ authorizationServer: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const confidential = (issuer?: string): ResolvedMcpServer => ({
      name: "mail",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(issuer === undefined ? {} : { issuer }),
        },
      },
    });
    // The resource names a sign-in server on another origin, which settings never pinned.
    const refused = yield* Effect.flip(oauth.start(confidential()));
    assert.include(refused.detail, "to a server it doesn't trust");
    assert.include(
      (yield* Effect.flip(oauth.start(confidential("https://accounts.example")))).detail,
      "to a server it doesn't trust",
    );

    // Pinned, it signs in there; repinning retires the grant before its secret goes anywhere.
    const pinned = confidential(elsewhere.base);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.isUndefined(yield* oauth.accessToken(confidential("https://accounts.example")));
    assert.isUndefined(yield* oauth.accessToken(confidential()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("ignores metadata that names another issuer", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ issuer: "https://issuer.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "spoofed",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes a Basic-only client with Basic, and a new client ID needs a new sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ basicOnly: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (clientId: string): ResolvedMcpServer => ({
      name: "basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId, clientSecret: { value: "client-secret", sensitive: true } },
      },
    });
    const current = server("mine");
    yield* oauth.complete(
      current,
      approve((yield* oauth.start(current)).authorizationUrl).toString(),
    );
    assert.strictEqual(yield* oauth.accessToken(current), "second");
    assert.deepStrictEqual(clientAuth(mock.tokenRequests), [
      { grant: "authorization_code", basic: true, secretInBody: false },
      { grant: "refresh_token", basic: true, secretInBody: false },
    ]);
    assert.isUndefined(yield* oauth.accessToken(server("someone-else")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows only standard OAuth error codes from a token endpoint", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenError: "see https://upstream.example/?token=abc" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "noisy",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const callback = approve((yield* oauth.start(server)).authorizationUrl);
    const error = yield* Effect.flip(oauth.complete(server, callback.toString()));
    assert.notInclude(error.detail, "upstream.example");
    assert.include(error.detail, "didn't accept the sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a token endpoint off the trusted issuer's origin unless settings pin it", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (tokenEndpoint?: string): ResolvedMcpServer => ({
      name: "split",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
        },
      },
    });
    // The issuer is the server's own, but its metadata sends the token exchange elsewhere.
    const refused = yield* Effect.flip(oauth.start(server()));
    assert.isTrue(refused.untrusted);
    const pinned = server(`${elsewhere.base}/token`);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    // A pin matches only that exact address.
    const slashed = server(`${elsewhere.base}/token/`);
    assert.isTrue((yield* Effect.flip(oauth.start(slashed))).untrusted);
    // Unpinned again, the grant is retired before a refresh could send the secret there.
    assert.isUndefined(yield* oauth.accessToken(server()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs a registered client in where the issuer's metadata puts its endpoints", () =>
  Effect.gen(function* () {
    // As PlanetScale does: registration and tokens on another host than the issuer.
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const server: ResolvedMcpServer = {
      name: "split",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    // The first token is near expiry, so it's refreshed, also at the issuer's token endpoint.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const signedIn = Effect.fn("signedIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  yield* oauth.complete(server, approve((yield* oauth.start(server)).authorizationUrl).toString());
  return oauth;
});

it.effect("keeps a grant through a token-endpoint outage, and forgets one the issuer refuses", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "flaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The upstream refused "first" and the token endpoint is down: no token now, grant kept.
    mock.refresh = { status: 503, body: {} };
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // Back up, and answering without `expires_in`: the new token carries no old expiry.
    mock.refresh = { status: 200, body: { access_token: "third" } };
    assert.strictEqual(yield* oauth.accessToken(server, "first"), "third");
    assert.strictEqual(yield* oauth.accessToken(server), "third");

    // A refused client is a settings problem: the grant stays for when it's fixed.
    mock.refresh = { status: 401, body: { error: "invalid_client" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // The issuer says the grant is gone for good: it is forgotten.
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a rotated grant when the request that started its refresh is cancelled", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "rotating",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The issuer retires "r" as it answers, and the caller stops before that answer lands.
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mock.refresh = {
      status: 200,
      body: { access_token: "second", refresh_token: "r2", expires_in: 3600 },
    };
    mock.held = { arrived: arrived.resolve, release: release.promise };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Effect.promise(() => arrived.promise);
    const waiting = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    const cancelling = yield* Fiber.interrupt(request).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    mock.held = undefined;
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    release.resolve();
    yield* Fiber.join(cancelling);

    // The refresh finished and saved: a caller waiting behind it never presents "r" again.
    assert.strictEqual(yield* Fiber.join(waiting), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes an idle sign-in ahead of its expiry", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "idle",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    /** Resolves once the next refresh reaches the token endpoint, with no caller asking. */
    const nextRefresh = (accessToken: string) => {
      const arrived = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: accessToken, expires_in: 3600 } };
      mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
      return Effect.promise(() => arrived.promise);
    };
    yield* configure(server);
    const oauth = yield* signedIn(server);

    // The first token is already inside the margin: refreshed after the minimum wait.
    const second = nextRefresh("second");
    yield* TestClock.adjust("1 minute");
    yield* second;
    assert.strictEqual(yield* oauth.accessToken(server), "second");

    // Its replacement lasts an hour, so the next refresh comes five minutes before it ends.
    const third = nextRefresh("third");
    yield* TestClock.adjust("55 minutes");
    yield* third;
    assert.strictEqual(yield* oauth.accessToken(server), "third");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps one grant per server address, even when two share a name", () =>
  Effect.gen(function* () {
    const first = yield* oauthServer();
    const second = yield* oauthServer();
    const named = (url: string): ResolvedMcpServer => ({
      name: "notes",
      transport: { type: "http", url, headers: [] },
    });
    const oauth = yield* signedIn(named(first.url));
    yield* signedIn(named(second.url));
    assert.isTrue(yield* oauth.holdsToken(named(first.url)));
    assert.isTrue(yield* oauth.holdsToken(named(second.url)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("finds metadata under an issuer's path and in a sign-in challenge", () =>
  Effect.gen(function* () {
    for (const discovery of ["oidc-appended", "challenge"] as const) {
      const mock = yield* oauthServer({ discovery });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: `found-${discovery}`,
        transport: { type: "http", url: mock.url, headers: [] },
      };
      assert.strictEqual(yield* oauth.status(server), "signedOut", discovery);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "distinguishes an untrusted MCP certificate from a failed connection and an HTTP 405",
  () =>
    Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: "private",
        transport: {
          type: "http",
          url: "https://private.example/mcp",
          headers: [{ name: "Authorization", value: "secret", sensitive: true }],
        },
      };
      const check = (code?: string) =>
        oauth.status(server).pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (_, init) => {
            if (init?.method === "HEAD" && code !== undefined) {
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error("private details"), { code }),
              });
            }
            return new Response(null, { status: 405 });
          }),
        );
      assert.strictEqual(yield* check("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), "untrustedCertificate");
      assert.strictEqual(yield* check("ECONNREFUSED"), "unreachable");
      assert.strictEqual(yield* check(), "noSignIn");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads no metadata past its size limit", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ oversizedMetadata: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "huge",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    // Nothing listening is told apart from a server without a sign-in.
    mock.close();
    assert.strictEqual(yield* oauth.status(server), "unreachable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("authenticates a confidential client with Basic when the server lists no method", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "default-basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId: "mine", clientSecret: { value: "client-secret", sensitive: true } },
      },
    };
    yield* signedIn(server);
    assert.deepStrictEqual(clientAuth(mock.tokenRequests), [
      { grant: "authorization_code", basic: true, secretInBody: false },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "proves each sign-in with its own state and PKCE verifier, and takes only the latest",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const digest = yield* Digest.Digest;
      const server = httpServer("proof", mock.url);
      const first = new URL((yield* oauth.start(server)).authorizationUrl);
      const second = new URL((yield* oauth.start(server)).authorizationUrl);
      for (const key of ["state", "code_challenge"]) {
        assert.notStrictEqual(first.searchParams.get(key), second.searchParams.get(key));
      }
      assert.strictEqual(second.searchParams.get("code_challenge_method"), "S256");
      assert.include(mock.registrations[0], `"client_name":"${APP_NAME}"`);

      // The address of the sign-in that was replaced, then the current one with a guessed state.
      const replaced = yield* Effect.flip(oauth.complete(server, approve(first.toString()).href));
      assert.include(replaced.detail, "isn't from this sign-in");
      const guessed = approve(second.toString());
      guessed.searchParams.delete("state");
      assert.include(
        (yield* Effect.flip(oauth.complete(server, guessed.href))).detail,
        "isn't from this sign-in",
      );
      assert.deepStrictEqual(mock.grants, []);

      yield* oauth.complete(server, approve(second.toString()).href);
      const exchange = mock.tokenRequests[0]!;
      const challenge = yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(exchange.verifier!),
      );
      assert.strictEqual(second.searchParams.get("code_challenge"), Base64Url.encode(challenge));
      assert.strictEqual(second.searchParams.get("redirect_uri"), exchange.redirectUri);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("lets a sign-in lapse after ten minutes", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = httpServer("late", mock.url);
    const callback = approve((yield* oauth.start(server)).authorizationUrl).href;
    yield* TestClock.adjust("601 seconds");
    const late = yield* Effect.flip(oauth.complete(server, callback));
    assert.include(late.detail, "Start the sign-in to late again");
    assert.deepStrictEqual(mock.grants, []);
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("completes a sign-in once, however often its address is pasted", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = httpServer("twice", mock.url);
    const callback = approve((yield* oauth.start(server)).authorizationUrl).href;
    const paste = oauth.complete(server, callback).pipe(Effect.result);
    const attempts = yield* Effect.all([paste, paste], { concurrency: "unbounded" });
    assert.deepStrictEqual(
      attempts.map(({ _tag }) => _tag),
      ["Success", "Success"],
    );
    assert.deepStrictEqual(mock.grants, ["authorization_code"]);
    const again = yield* Effect.flip(oauth.complete(server, callback));
    assert.include(again.detail, "Start the sign-in to twice again");
    assert.deepStrictEqual(mock.grants, ["authorization_code"]);
    assert.isTrue(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses another server's answer, and never sends its code anywhere", () =>
  Effect.gen(function* () {
    const mine = yield* oauthServer();
    const theirs = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    // The same name in two projects, each at its own address.
    const server = httpServer("notes", mine.url);
    const other = httpServer("notes", theirs.url);
    const answer = approve((yield* oauth.start(server)).authorizationUrl);
    const otherAnswer = approve((yield* oauth.start(other)).authorizationUrl);
    // Even on this sign-in's own redirect address, its state is not the other's.
    const mixed = new URL(answer);
    mixed.searchParams.set("state", otherAnswer.searchParams.get("state")!);
    for (const address of [otherAnswer, mixed]) {
      assert.include(
        (yield* Effect.flip(oauth.complete(server, address.href))).detail,
        "isn't from this sign-in",
      );
    }
    assert.deepStrictEqual([mine.grants, theirs.grants], [[], []]);
    yield* oauth.complete(server, answer.href);
    assert.isTrue(yield* oauth.holdsToken(server));
    assert.isFalse(yield* oauth.holdsToken(other));
    assert.deepStrictEqual(theirs.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs in over plain HTTP only on this machine", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const requested: Array<string> = [];
    const remote = yield* Effect.flip(
      oauth.start(httpServer("plain", "http://mcp.example/mcp")),
    ).pipe(
      Effect.provideService(FetchHttpClient.Fetch, async (input) => {
        requested.push(String(input));
        return new Response(null, { status: 404 });
      }),
    );
    assert.include(remote.detail, "doesn't offer an OAuth sign-in");
    assert.deepStrictEqual(requested, []);

    const mock = yield* oauthServer({ authorizationEndpoint: "http://attacker.example/authorize" });
    const elsewhere = yield* Effect.flip(oauth.start(httpServer("page", mock.url)));
    assert.include(elsewhere.detail, "doesn't offer an OAuth sign-in");
    assert.deepStrictEqual(mock.registrations, []);

    for (const address of [
      "https://mcp.example/mcp",
      "http://localhost:3000/mcp",
      "http://app.localhost/mcp",
      "http://127.0.0.2/mcp",
      "http://[::1]:3000/mcp",
    ]) {
      assert.isDefined(parseCredentialDestination(address), address);
    }
    for (const address of [
      "http://mcp.example/mcp",
      "http://localhost.example/mcp",
      "http://127.0.0.1.example/mcp",
      "http://192.168.0.2/mcp",
      "https://user:password@mcp.example/mcp",
      "ftp://localhost/mcp",
      "mcp.example",
    ]) {
      assert.isUndefined(parseCredentialDestination(address), address);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("never asks this machine or its network on behalf of a server elsewhere", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    for (const issuer of [
      "http://127.0.0.1:8080",
      "https://localhost",
      "https://localhost.",
      "https://10.1.2.3",
      "https://167838211",
      "https://100.64.0.1",
      "https://169.254.169.254",
      "https://172.31.0.1",
      "https://192.168.1.1",
      "https://0.0.0.0",
      "https://[::]",
      "https://[::1]",
      "https://[::ffff:10.1.2.3]",
      "https://[fd00::1]",
      "https://[fe80::1]",
      "https://nas.local",
      "https://metadata.internal",
    ]) {
      const requested: Array<string> = [];
      const refused = yield* Effect.flip(
        oauth.start(httpServer("remote", `https://mcp.example/${issuer.length}`)),
      ).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input) => {
          const url = String(input);
          requested.push(url);
          return url.includes("oauth-protected-resource")
            ? Response.json({ authorization_servers: [issuer] })
            : Response.json({
                issuer,
                authorization_endpoint: `${issuer}/authorize`,
                token_endpoint: `${issuer}/token`,
                registration_endpoint: `${issuer}/register`,
              });
        }),
      );
      assert.include(refused.detail, "doesn't offer an OAuth sign-in");
      assert.isAbove(requested.length, 0);
      for (const url of requested) assert.equal(new URL(url).hostname, "mcp.example");
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("stops refreshing a sign-in in the background once settings name another client", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const withClient = (oauth?: McpServerOAuth): ResolvedMcpServer => ({
      name: "changed",
      transport: { type: "http", url: mock.url, headers: [], ...(oauth && { oauth }) },
    });
    const changes: ReadonlyArray<ResolvedMcpServer> = [
      withClient({ clientId: "other" }),
      withClient({ clientId: "mine", issuer: "https://issuer.example" }),
      withClient({ clientId: "mine", tokenEndpoint: "https://issuer.example/token" }),
      withClient(),
    ];
    const server = withClient({ clientId: "mine" });
    for (const [index, change] of changes.entries()) {
      yield* configure(server);
      const oauth = yield* signedIn(server);
      const before = mock.grants.length;
      yield* configure(change);
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(mock.grants.length, before, `change ${index}`);
      // Asking under the settings as they are now finds no sign-in to send either.
      assert.isUndefined(yield* oauth.accessToken(change));
      assert.strictEqual(mock.grants.length, before, `change ${index}`);
      yield* oauth.signOut(server);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps one sign-in per definition, shared by the projects that inherit it", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const client = (clientId: string) =>
      ({
        enabled: true,
        transport: { type: "http", url: mock.url, headers: [], oauth: { clientId } },
      }) as const;
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { notes: client("shared") },
      projectSettingsOverrides: {
        [ProjectId.make("one")]: { mcpServers: { notes: client("shared") } },
        [ProjectId.make("two")]: { mcpServers: { notes: client("other") } },
        // Only a switch on the environment's server.
        [ProjectId.make("inheriting")]: { mcpServers: { notes: { enabled: true } } },
      },
    };
    const serverFor = (project: string | null) =>
      resolveAgentTools(settings, project === null ? null : ProjectId.make(project)).servers[0]!;
    const oauth = yield* signedIn(serverFor(null));
    assert.isTrue(yield* oauth.holdsToken(serverFor("inheriting")));
    assert.isFalse(yield* oauth.holdsToken(serverFor("one")));
    assert.isFalse(yield* oauth.holdsToken(serverFor("two")));

    yield* signedIn(serverFor("two"));
    yield* oauth.signOut(serverFor("two"));
    assert.isTrue(yield* oauth.holdsToken(serverFor(null)));
    yield* oauth.signOut(serverFor("inheriting"));
    assert.isFalse(yield* oauth.holdsToken(serverFor(null)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("names a server to its sign-in server without what a variable filled in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ unnamedResource: true });
    const { origin } = new URL(mock.base);
    const cases: ReadonlyArray<readonly [written: string, resource: string]> = [
      ["${ORIGIN}/mcp", `${origin}/mcp`],
      [`${origin}/mcp?key=\${KEY}`, `${origin}/mcp`],
      [`${origin}/team/\${KEY}/mcp`, `${origin}/team`],
      [`${origin}/mcp-\${KEY}`, origin],
      ["${BASE}", origin],
      ["${BASE}/mcp?team=1", origin],
      ["${ORIGIN}/mcp?team=1", `${origin}/mcp?team=1`],
      [`${origin}/mcp?team=1`, `${origin}/mcp?team=1`],
    ];
    const environment: Record<string, string> = {
      ORIGIN: origin,
      BASE: `${origin}/filled-key`,
      KEY: "filled-key",
    };
    for (const [written, resource] of cases) {
      const [server] = expandEnvironmentReferences(
        [httpServer("identified", written)],
        (name) => environment[name],
      ).servers;
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const { authorizationUrl } = yield* oauth.start(server!);
      assert.strictEqual(new URL(authorizationUrl).searchParams.get("resource"), resource, written);
      assert.notInclude(authorizationUrl, "filled-key");
      yield* oauth.complete(server!, approve(authorizationUrl).href);
      yield* oauth.accessToken(server!);
      assert.deepStrictEqual(
        mock.tokenRequests.splice(0).map(({ resource: sent }) => sent),
        [resource, resource],
        written,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a client secret to no host that only a variable names", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (issuer?: string) =>
      expandEnvironmentReferences(
        [
          {
            name: "variable-host",
            transport: {
              type: "http",
              url: "${ORIGIN}/mcp",
              headers: [],
              oauth: {
                clientId: "mine",
                clientSecret: { value: "client-secret", sensitive: true },
                ...(issuer === undefined ? {} : { issuer }),
              },
            },
          },
        ],
        () => mock.base,
      ).servers[0]!;
    assert.isTrue((yield* Effect.flip(oauth.start(server()))).untrusted);
    // Written out in settings, the sign-in server is what the secret was entered for.
    yield* signedIn(server(mock.base));
    assert.deepStrictEqual(mock.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("uses a sign-in server on the network only for a server that is there too", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const start = (mcp: string, endpoint: string) => {
      const issuer = mcp;
      return oauth.start(httpServer("network", `${mcp}/mcp`)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input) => {
          const url = String(input);
          if (url.includes("oauth-protected-resource")) {
            return Response.json({ authorization_servers: [issuer] });
          }
          return url.endsWith("/register")
            ? Response.json({ client_id: "registered" })
            : Response.json({
                issuer,
                authorization_endpoint: `${endpoint}/authorize`,
                token_endpoint: `${endpoint}/token`,
                registration_endpoint: `${endpoint}/register`,
              });
        }),
        Effect.result,
        Effect.map(({ _tag }) => _tag),
      );
    };
    // The issuer is the server's own; its endpoints are elsewhere.
    assert.strictEqual(yield* start("https://a.example", "https://b.example"), "Success");
    assert.strictEqual(yield* start("https://c.example", "https://10.0.0.5"), "Failure");
    assert.strictEqual(yield* start("https://d.example", "https://sso.internal"), "Failure");
    assert.strictEqual(yield* start("https://10.0.0.4", "https://10.0.0.5"), "Success");
    assert.strictEqual(yield* start("https://mcp.internal", "https://192.168.0.5"), "Success");
    assert.strictEqual(yield* start("https://mcp2.internal", "https://sso.example"), "Success");
    // Not this machine, though.
    assert.strictEqual(yield* start("https://mcp3.internal", "https://127.0.0.1"), "Failure");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("asks nothing of an address no credential may go to", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    for (const url of ["http://mcp.example/mcp", "https://user:password@mcp.example/mcp"]) {
      const requested: Array<string> = [];
      const status = yield* oauth.status(httpServer("refused", url)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input) => {
          requested.push(String(input));
          return new Response(null, { status: 405 });
        }),
      );
      assert.strictEqual(status, "noSignIn");
      assert.deepStrictEqual(requested, []);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("completes a sign-in only for whoever started it", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = httpServer("started", mock.url);
    const callback = approve((yield* oauth.start(server, "mine")).authorizationUrl).href;
    for (const other of ["theirs", undefined]) {
      const refused = yield* Effect.flip(oauth.complete(server, callback, other));
      assert.include(refused.detail, "Start the sign-in to started again");
    }
    assert.deepStrictEqual(mock.grants, []);
    // Their tries left it as it was.
    yield* oauth.complete(server, callback, "mine");
    assert.isTrue(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a sign-in that is wanted again by the time it would be forgotten", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server = httpServer("back", mock.url);
    const oauth = yield* signedIn(server);
    const asked: Array<boolean> = [];
    const answer = (keep: boolean) =>
      Effect.gen(function* () {
        // Asked while the sign-in is still there, with nothing able to replace it.
        asked.push(yield* oauth.holdsToken(server));
        return keep;
      });
    yield* oauth.signOut(server, answer(true));
    assert.isTrue(yield* oauth.holdsToken(server));
    yield* oauth.signOut(server, answer(false));
    assert.isFalse(yield* oauth.holdsToken(server));
    assert.deepStrictEqual(asked, [true, true]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("offers no page that isn't a web address", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    for (const page of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x"]) {
      const mock = yield* oauthServer({ authorizationEndpoint: page });
      const refused = yield* Effect.flip(oauth.start(httpServer("page", mock.url)));
      assert.include(refused.detail, "doesn't offer an OAuth sign-in");
      assert.notInclude(refused.detail, page);
      assert.deepStrictEqual(mock.registrations, []);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("stays signed out when a background refresh was under way", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server = httpServer("leaving", mock.url);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mock.refresh = {
      status: 200,
      body: { access_token: "second", refresh_token: "r2", expires_in: 3600 },
    };
    mock.held = { arrived: arrived.resolve, release: release.promise };
    yield* configure(server);
    const oauth = yield* signedIn(server);
    yield* TestClock.adjust("1 minute");
    yield* Effect.promise(() => arrived.promise);

    const leaving = yield* oauth.signOut(server).pipe(Effect.forkChild({ startImmediately: true }));
    release.resolve();
    yield* Fiber.join(leaving);

    assert.isFalse(yield* oauth.holdsToken(server));
    assert.isUndefined(yield* oauth.accessToken(server));
    const grants = [...mock.grants];
    yield* TestClock.adjust("2 hours");
    assert.deepStrictEqual(mock.grants, grants);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("forgets a waiting sign-in when the user signs out", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = httpServer("undecided", mock.url);
    const callback = approve((yield* oauth.start(server)).authorizationUrl).href;
    yield* oauth.signOut(server);
    assert.include(
      (yield* Effect.flip(oauth.complete(server, callback))).detail,
      "Start the sign-in to undecided again",
    );
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps every credential out of errors, logs and spans", () => {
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
  const failingStore = Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      let writes = 0;
      return ServerSecretStore.ServerSecretStore.of({
        ...store,
        // The first grant is saved; the disk is full for its refresh.
        set: (name, value) =>
          (writes += 1) === 1
            ? store.set(name, value)
            : Effect.fail(
                new ServerSecretStore.SecretStorePersistError({ resource: name, cause: "full" }),
              ),
      });
    }),
  ).pipe(Layer.provide(ServerSecretStore.layer));
  return Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "private",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "leak-client-secret", sensitive: true },
        },
      },
    };
    const callback = approve((yield* oauth.start(server)).authorizationUrl);
    callback.searchParams.set("code", "leak-code");
    const elsewhere = new URL(callback);
    elsewhere.pathname = "/elsewhere";
    record(yield* Effect.flip(oauth.complete(server, elsewhere.href)));
    yield* oauth.complete(server, callback.href);

    mock.refresh = {
      status: 200,
      body: { access_token: "leak-access", refresh_token: "leak-refresh", expires_in: 60 },
    };
    assert.strictEqual(yield* oauth.accessToken(server), "leak-access");
    // An issuer that echoes what it was sent.
    mock.refresh = {
      status: 400,
      body: { error: "leak-access", error_description: "leak-refresh leak-client-secret" },
    };
    record(yield* oauth.accessToken(server, "leak-access"), yield* oauth.status(server));

    const verifier = mock.tokenRequests[0]!.verifier!;
    const all = recorded.join("\n");
    // The save that failed was logged, so the log itself was captured.
    assert.include(all, "mcp-client-oauth.save-failed");
    assert.include(all, "McpClientOAuth.complete");
    assert.notInclude(all, "leak-");
    assert.notInclude(all, verifier);
    assert.notInclude(all, callback.searchParams.get("state")!);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      McpClientOAuth.layer.pipe(
        Layer.provideMerge(failingStore),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
        Layer.provideMerge(
          Logger.layer(
            [Logger.make(({ message, cause, fiber }) => record(message, cause, String(fiber.id)))],
            { mergeWithExisting: false },
          ),
        ),
        Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
      ),
    ),
  );
});
