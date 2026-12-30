import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ThreadHandlers from "./handlers.ts";
import { normalizeAnswerKeys } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const decodeReplyResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ runId: Schema.String, replies: Schema.Array(Schema.String) }),
      Schema.Struct({ code: Schema.String, message: Schema.String }),
    ]),
  ),
);

it.effect(
  "syy3_suggest_replies routes through ThreadManagementService and rejects outside or inactive callers",
  () =>
    Effect.gen(function* () {
      const activeThreadId = ThreadId.make("thread:suggest:active");
      const idleThreadId = ThreadId.make("thread:suggest:idle");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const runId = RunId.make("run:suggest:1");
      const recordedCalls: Array<{
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly providerInstanceId: ProviderInstanceId;
        readonly replies: ReadonlyArray<string>;
      }> = [];
      let rejectReason: string | null = null;

      const shells = new Map([
        [activeThreadId, liveThreadShell(activeThreadId, { activeRunId: runId })],
        [idleThreadId, liveThreadShell(idleThreadId, { activeRunId: null })],
      ]);

      const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
        suggestRunReplies: (input) => {
          if (rejectReason !== null) {
            return Effect.fail(
              new ThreadManagement.ThreadManagementReplySuggestionsRejectedError({
                threadId: input.threadId,
                problem: rejectReason,
              }),
            );
          }
          recordedCalls.push({
            threadId: input.threadId,
            runId: input.runId,
            providerInstanceId: input.providerInstanceId,
            replies: input.replies,
          });
          return Effect.succeed({ runId: input.runId, replies: input.replies });
        },
      });

      const serverLayer = McpHttpServer.toolkitRegistration(
        ThreadToolkit,
        ThreadHandlers.layer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(threadsLayer),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(
          Layer.mock(ProviderContinuationRequests.ProviderContinuationRequests)({
            settled: () => undefined,
          }),
        ),
        Layer.provide(
          Layer.mock(SecureRandom.SecureRandom)({
            uuidV4: () => Effect.succeed("00000000-0000-4000-8000-000000000001"),
          }),
        ),
      );

      const call = (
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown>,
      ) =>
        McpServer.McpServer.pipe(
          Effect.flatMap((server) =>
            server.callTool({ name: "syy3_suggest_replies", arguments: args }),
          ),
          Effect.flatMap(({ content }) =>
            decodeReplyResult(
              content.map((part) => (part.type === "text" ? part.text : "")).join(""),
            ),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );

      const activeScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        requestNamespace: `provider:${activeThreadId}`,
        thread: {
          threadId: activeThreadId,
          providerSessionId: `provider:${activeThreadId}`,
          providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const idleScope: McpInvocationContext.McpInvocationScope = {
        ...activeScope,
        requestNamespace: `provider:${idleThreadId}`,
        thread: {
          threadId: idleThreadId,
          providerSessionId: `provider:${idleThreadId}`,
          providerInstanceId,
        },
      };
      const outsideScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        requestNamespace: "client:1",
        thread: undefined,
        client: { sessionId: "session:1", label: "External", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };

      const runProgram = Effect.gen(function* () {
        // Active in-thread caller succeeds and always targets its own verified active run.
        const ok = yield* call(activeScope, { replies: ["OK", "Wait"] });
        expect(ok).toEqual({ runId, replies: ["OK", "Wait"] });
        expect(recordedCalls).toEqual([
          { threadId: activeThreadId, runId, providerInstanceId, replies: ["OK", "Wait"] },
        ]);

        // Raw trailing newlines must reach server validation untouched (not trimmed by schema).
        yield* call(activeScope, { replies: ["OK\n"] });
        expect(recordedCalls.at(-1)?.replies).toEqual(["OK\n"]);

        // Outside MCP client is hidden from seeing or calling the tool.
        const outside = yield* call(outsideScope, { replies: ["OK"] }).pipe(Effect.flip);
        expect(outside).toMatchObject({ _tag: "InvalidParams" });

        // Inactive thread caller is refused before reaching the service.
        const idle = yield* call(idleScope, { replies: ["OK"] });
        expect(idle).toMatchObject({ code: "parent_not_active" });

        // Service-level rejection (e.g. delegated child) maps cleanly to invalid_request.
        rejectReason =
          "Reply suggestions are not available in delegated child or workflow threads.";
        const rejected = yield* call(activeScope, { replies: ["OK"] });
        expect(rejected).toEqual({
          code: "invalid_request",
          message: rejectReason,
        });
      });

      yield* runProgram.pipe(Effect.provide(serverLayer));
    }),
);
