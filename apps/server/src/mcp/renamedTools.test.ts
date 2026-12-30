import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, RENAMED_MCP_TOOLS, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as WebhookNotifications from "../notifications/WebhookNotifications.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as NotifyHandlers from "./toolkits/notify/handlers.ts";
import { NotifyToolkit } from "./toolkits/notify/tools.ts";

const threadId = ThreadId.make("thread-renamed");
const environmentId = EnvironmentId.make("environment-renamed");
const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "thread",
  thread: {
    threadId,
    providerSessionId: "session-renamed",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const outsideScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "outside", label: "Outside", access: "read-only" },
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const scopes = new Map([
  ["thread", threadScope],
  ["outside", outsideScope],
]);

interface Reply {
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
  };
  readonly error?: { readonly message: string };
}

it.effect(
  "answers a tool's name before its rename exactly as its name now, and never lists it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const notices: Array<WebhookNotifications.WebhookNotice> = [];
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerUsageRegistration,
            McpHttpServer.toolkitRegistration(NotifyToolkit, NotifyHandlers.layer),
            McpHttpServer.layerRenamedTools,
            McpHttpServer.layerToolSearch,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              }),
              Layer.mock(WebhookNotifications.WebhookNotifications)({
                notify: (notice) =>
                  Effect.sync(() => {
                    notices.push(notice);
                    return "queued" as const;
                  }),
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                // The registry holds threads only; an outside client's scope stands in for its sign-in.
                resolve: (token) => Effect.succeed(scopes.get(token) as never),
              }),
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const http = yield* HttpClient.HttpClient;
        const connect = Effect.fnUntraced(function* (token: string, exposure?: string) {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const initialized = yield* http.post("/mcp", {
            headers,
            body: HttpBody.jsonUnsafe({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "probe", version: "1.0.0" },
              },
            }),
          });
          const rpc = (method: string, params: object) =>
            http
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialized.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
              })
              .pipe(
                Effect.flatMap((response) => response.json),
                Effect.map((body) => body as Reply),
              );
          return {
            names: rpc("tools/list", {}).pipe(
              Effect.map((reply) => reply.result?.tools?.map(({ name }) => name).toSorted()),
            ),
            call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
          };
        });

        const thread = yield* connect("thread");
        const proxy = yield* connect("thread", "deferred-proxy");
        const outside = yield* connect("outside");
        const notice = { title: "Deploy finished", message: "All green." };

        expect(yield* thread.names).toEqual(["syy3_notify_user", "syy3_usage_read"]);
        expect(yield* outside.names).toEqual(["syy3_usage_read"]);

        const sent = yield* thread.call("syy3_notify_user", notice);
        expect(sent.result?.structuredContent).toMatchObject({ status: "queued" });
        expect(yield* thread.call("notify_user", notice)).toEqual(sent);
        expect(yield* proxy.call("tool_call", { name: "notify_user", arguments: notice })).toEqual(
          sent,
        );
        const asSent = { event: "agent", level: "info", ...notice, threadId };
        expect(notices).toEqual([asSent, asSent, asSent]);

        // Bad arguments and outside clients are refused by either name.
        const bad = yield* thread.call("syy3_notify_user", { ...notice, extra: true });
        expect(bad.error ?? bad.result?.isError).toBeTruthy();
        expect(yield* thread.call("notify_user", { ...notice, extra: true })).toEqual(bad);
        // Both results are kept under the name now, so an adapter claims them by either name.
        for (const name of ["mcp__t3-code__notify_user", "mcp__t3-code__syy3_notify_user"]) {
          const kept = yield* sessions.takeToolResult(threadId, name, { ...notice, extra: true });
          expect(kept).toEqual({ isError: true });
        }
        for (const name of ["syy3_notify_user", "notify_user"]) {
          expect((yield* outside.call(name, notice)).error?.message).toContain("not found");
        }
        expect(notices).toHaveLength(3);

        const usage = yield* outside.call("syy3_usage_read", {});
        expect(usage.result?.structuredContent).toEqual({ providers: [] });
        expect(yield* outside.call("t3_usage_read", {})).toEqual(usage);

        for (const [before, now] of RENAMED_MCP_TOOLS.filter(
          ([name]) => !name.includes("replies"),
        )) {
          const found = yield* proxy.call("tool_search", { query: before });
          const offered = found.result?.structuredContent as Reply["result"];
          const names = offered?.tools?.map(({ name }) => name) ?? [];
          expect(names[0]).toBe(now);
          expect(names).not.toContain(before);
        }
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, McpProviderSessions.layer),
      ),
    ),
);
