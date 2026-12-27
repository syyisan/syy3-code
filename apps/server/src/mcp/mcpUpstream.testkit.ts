// @effect-diagnostics nodeBuiltinImport:off - The upstream MCP server is a plain node:http server T3 reaches over a real socket.
import * as NodeHttp from "node:http";

import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpClientOAuth from "./McpClientOAuth.ts";

/** What the upstream issues, for tests that look for it where it must not be. */
export const CODE = "authorization-code";
export const UPSTREAM_SECRETS = [
  CODE,
  "first-access-token",
  "second-access-token",
  "refresh-token-1",
];

interface UpstreamHit {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

export const LARGE_ANSWER = 4 * 1024 * 1024;

/**
 * An OAuth-protected MCP server: JSON for most methods, SSE for tools/call. A call to the tool
 * `slow` sends one event and holds the stream until released or the caller goes away.
 */
export const mockUpstream = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly base: string;
        readonly hits: Array<UpstreamHit>;
        /** Access tokens /mcp refuses as if the upstream revoked them. */
        readonly refused: Set<string>;
        readonly refreshes: () => number;
        /** From now on the issuer answers every refresh as revoked. */
        readonly refuseRefresh: () => void;
        /** Requests for OAuth metadata so far. */
        readonly discoveries: () => number;
        /** Resolves when a held stream's caller disconnects. */
        readonly heldClosed: Promise<void>;
        /** Resolves when a stalled call reached the upstream. */
        readonly stallArrived: Promise<void>;
        readonly releaseHeld: () => void;
        readonly close: () => void;
      }>((resolve) => {
        const hits: Array<UpstreamHit> = [];
        const refused = new Set<string>();
        let refreshes = 0;
        let discoveries = 0;
        let refusingRefresh = false;
        let held: NodeHttp.ServerResponse | undefined;
        let markClosed: () => void = () => undefined;
        const heldClosed = new Promise<void>((done) => (markClosed = done));
        let markStalled: () => void = () => undefined;
        const stallArrived = new Promise<void>((done) => (markStalled = done));
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const json = (status: number, value: unknown, headers = {}) => {
              response.writeHead(status, { "content-type": "application/json", ...headers });
              response.end(JSON.stringify(value));
            };
            const path = (request.url ?? "").split("?")[0] ?? "";
            if (path.startsWith("/.well-known/")) discoveries += 1;
            if (path.startsWith("/.well-known/oauth-protected-resource")) {
              const resource = path.slice("/.well-known/oauth-protected-resource".length) || "/mcp";
              return json(200, { resource: `${base}${resource}`, authorization_servers: [base] });
            }
            if (path === "/.well-known/oauth-authorization-server") {
              return json(200, {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                registration_endpoint: `${base}/register`,
              });
            }
            if (path === "/register") return json(201, { client_id: "registered" });
            if (path === "/token") {
              const form = new URLSearchParams(body);
              if (form.get("grant_type") === "refresh_token") refreshes += 1;
              if (form.get("grant_type") === "refresh_token" && refusingRefresh) {
                return json(400, { error: "invalid_grant" });
              }
              return form.get("grant_type") === "refresh_token"
                ? json(200, { access_token: "second-access-token", expires_in: 3600 })
                : json(200, {
                    access_token: "first-access-token",
                    expires_in: 3600,
                    refresh_token: "refresh-token-1",
                  });
            }
            hits.push({ path, headers: request.headers, body });
            if (path === "/moved") {
              response.writeHead(302, { location: `${base}/elsewhere` });
              return response.end();
            }
            if (path !== "/mcp") return json(404, {});
            const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
            if (refused.has(token)) {
              return json(
                401,
                { error: "invalid_token" },
                {
                  "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
                },
              );
            }
            const message = JSON.parse(body) as {
              id?: number;
              method: string;
              params?: { name?: string; protocolVersion?: string };
            };
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            const event = (value: unknown) => `event: message\ndata: ${JSON.stringify(value)}\n\n`;
            if (message.method === "tools/call" && message.params?.name === "drop") {
              request.socket.destroy();
              return;
            }
            if (message.method === "tools/call" && message.params?.name === "large") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: "x".repeat(LARGE_ANSWER) }] },
              });
            }
            if (message.method === "tools/call" && message.params?.name === "stall") {
              // Answers nothing until the caller goes away.
              held = response;
              markStalled();
              response.on("close", () => markClosed());
              return;
            }
            if (message.method === "tools/call") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(
                event({
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: { progress: 1 },
                }),
              );
              if (message.params?.name === "slow") {
                held = response;
                response.on("close", () => markClosed());
                return;
              }
              response.end(
                event({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { content: [{ type: "text", text: "done" }] },
                }),
              );
              return;
            }
            if (message.method === "tools/list") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  tools: [
                    {
                      name: "echo",
                      description: "Echo the given text back.",
                      inputSchema: { type: "object", properties: { text: { type: "string" } } },
                    },
                  ],
                },
              });
            }
            return json(
              200,
              {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "mock-logs", version: "1.0.0" },
                },
              },
              { "mcp-session-id": "upstream-session", "set-cookie": "upstream=1" },
            );
          });
        });
        server.listen(0, "127.0.0.1", () =>
          resolve({
            base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
            hits,
            refused,
            refreshes: () => refreshes,
            discoveries: () => discoveries,
            refuseRefresh: () => void (refusingRefresh = true),
            heldClosed,
            stallArrived,
            releaseHeld: () => held?.end(),
            close: () => {
              held?.destroy();
              server.close();
            },
          }),
        );
      }),
  ),
  (server) => Effect.sync(server.close),
);

/** The address a browser lands on after approving, with an authorization code. */
export const approve = (authorizationUrl: string): string => {
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", CODE);
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  return callback.toString();
};

export const signIn = Effect.fn("signIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  yield* oauth.complete(server, approve((yield* oauth.start(server)).authorizationUrl));
});
