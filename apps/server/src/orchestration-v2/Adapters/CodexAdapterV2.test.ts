// @effect-diagnostics nodeBuiltinImport:off - Codex's callback listener is a plain node:http server.
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";

import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { startLeftPromptUnsent } from "../promptDelivery.ts";
import {
  makeProviderTextDeltaCoalescer,
  type ProviderTextDeltaUpdate,
} from "./ProviderTextDeltaCoalescer.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  CheckpointId,
  CodexSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ServerSettingsError,
  ThreadId,
  TurnItemId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as CodexError from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { mcpFailureKey } from "@t3tools/shared/agentTools";
import { CODEX_UPDATED_NOTICE } from "@t3tools/shared/codexUpdatedNotice";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as PlatformError from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Scope from "effect/Scope";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";

import packageJson from "../../../package.json" with { type: "json" };
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { codexUntrustedProjects } from "../../provider/codexUntrustedProjects.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as ProviderSdkImports from "../../provider/providerSdkImports.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { withCodexReplayChildMetadata } from "./CodexAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";

const replayTranscriptJson = Schema.fromJsonString(CodexReplay.CodexAppServerReplayTranscript);
const encodeReplayTranscriptJson = Schema.encodeEffect(replayTranscriptJson);
const decodeReplayTranscriptJson = Schema.decodeUnknownEffect(replayTranscriptJson);
const encodeStringJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const layerAdapterServices = Layer.merge(
  McpProviderSessions.layer,
  ServerSettings.layerTest().pipe(Layer.orDie),
);
const isProviderAdapterEventStreamError = Schema.is(
  ProviderAdapter.ProviderAdapterEventStreamError,
);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const citingZebraProbe = (comment: string) =>
  expandAssistantCitationsForProvider(
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("message-1"),
      text: "My attempt to invoke $zebra-probe was blocked.",
      start: 0,
      end: 46,
      prefix: "Use $zebra-probe now. ",
      suffix: " Then $zebra-probe again.",
      comment,
    }),
  );

describe("CodexAdapterV2 context usage", () => {
  it("uses the current context rather than cumulative processed tokens", () => {
    const usage = CodexAdapterV2.codexProviderTurnTokenUsage(
      {
        total: {
          totalTokens: 180_000,
          inputTokens: 160_000,
          cachedInputTokens: 20_000,
          outputTokens: 20_000,
          reasoningOutputTokens: 5_000,
        },
        last: {
          totalTokens: 50_000,
          inputTokens: 45_000,
          cachedInputTokens: 10_000,
          outputTokens: 5_000,
          reasoningOutputTokens: 1_000,
        },
        modelContextWindow: 200_000,
      },
      "2026-08-29T00:00:00.000Z",
    );

    assert.deepEqual(usage, {
      usedTokens: 50_000,
      maxTokens: 200_000,
      inputTokens: 45_000,
      cachedInputTokens: 10_000,
      outputTokens: 5_000,
      reasoningOutputTokens: 1_000,
      updatedAt: "2026-08-29T00:00:00.000Z",
    });
  });
});

describe("CodexAdapterV2 assistant message streaming", () => {
  it.effect("flushes buffered text synchronously before item and turn completion", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "item final" });
      const completedText = yield* coalescer.complete({
        turnId: "turn-1",
        itemId: "message-1",
      });
      yield* coalescer.append({ turnId: "turn-1", itemId: "message-2", delta: "turn final" });
      yield* coalescer.flushTurn("turn-1");

      assert.equal(completedText, "item final");
      assert.deepEqual(yield* Ref.get(updates), [
        { turnId: "turn-1", itemId: "message-1", text: "item final", completed: true },
        { turnId: "turn-1", itemId: "message-2", text: "turn final", completed: true },
      ]);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;
      assert.equal((yield* Ref.get(updates)).length, 2);
    }),
  );
});

describe("CodexAdapterV2 runtime policy", () => {
  it.effect("routes subscription-sharing subagents through T3 delegation", () =>
    Effect.gen(function* () {
      const build = (subscriptionSharing: boolean) =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-delegation",
          codexInput: [{ type: "text", text: "Ask a subagent to review this change." }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasT3Mcp: true,
          subscriptionSharing,
        });

      const sharing = yield* build(true);
      const sharingInstructions = sharing.additionalContext?.["t3_code_orchestration_01"]?.value;
      assert.include(sharingInstructions, "Use `delegate_task` for subagents");
      assert.notInclude(sharingInstructions, "spawn_agent");

      const local = yield* build(false);
      assert.include(local.additionalContext?.["t3_code_orchestration_01"]?.value, "spawn_agent");
    }),
  );

  it.effect.each([undefined, false, true])(
    "selects native collaboration modes without prompt overrides with hasT3Mcp=%s",
    (hasT3Mcp) =>
      Effect.gen(function* () {
        for (const interactionMode of ["plan", "default"] as const) {
          for (const reasoningEffort of [undefined, "high"] as const) {
            const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
              nativeThreadId: "native-mode-switch",
              codexInput: [{ type: "text", text: "test" }],
              runtimePolicy: { runtimeMode: "full-access", interactionMode, cwd: null },
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
                ...(reasoningEffort === undefined
                  ? {}
                  : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
              },
              ...(hasT3Mcp === undefined ? {} : { hasT3Mcp }),
            });

            assert.deepEqual(params.collaborationMode, {
              mode: interactionMode,
              settings: {
                model: "gpt-5.4",
                ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
              },
            });
            assert.equal(params.effort, reasoningEffort);
            // Some Responses providers reject `detailed`; `auto` is the most detailed a model supports.
            assert.equal(params.summary, "auto");
            assert.equal(params.additionalContext !== undefined, hasT3Mcp === true);
          }
        }
      }),
  );

  it.effect("derives concrete Codex turn policies from every T3 runtime mode", () =>
    Effect.gen(function* () {
      const build = (
        runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
      ) =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: `native-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode,
            interactionMode: "default",
            cwd: null,
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
        });

      const approvalRequired = yield* build("approval-required");
      const autoAcceptEdits = yield* build("auto-accept-edits");
      const auto = yield* build("auto");
      const fullAccess = yield* build("full-access");

      assert.equal(approvalRequired.approvalPolicy, "untrusted");
      assert.equal(approvalRequired.approvalsReviewer, "user");
      assert.equal(approvalRequired.sandboxPolicy?.type, "readOnly");
      assert.equal(autoAcceptEdits.approvalPolicy, "on-request");
      assert.equal(autoAcceptEdits.approvalsReviewer, "user");
      assert.equal(autoAcceptEdits.sandboxPolicy?.type, "workspaceWrite");
      assert.equal(auto.approvalPolicy, "on-request");
      assert.equal(auto.approvalsReviewer, "auto_review");
      assert.equal(auto.sandboxPolicy?.type, "workspaceWrite");
      assert.deepEqual(fullAccess.approvalPolicy, {
        granular: {
          mcp_elicitations: true,
          request_permissions: false,
          rules: false,
          sandbox_approval: false,
          skill_approval: false,
        },
      });
      assert.equal(fullAccess.approvalsReviewer, "user");
      assert.equal(fullAccess.sandboxPolicy?.type, "dangerFullAccess");
    }),
  );

  it.effect("grants a multi-folder thread's other folders only to a writable sandbox", () =>
    Effect.gen(function* () {
      const workspace = {
        folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
        extraRoots: ["/work/api"],
      };
      const build = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: `native-workspace-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/work/app", workspace },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasT3Mcp: false,
        });

      const autoAcceptEdits = yield* build("auto-accept-edits");
      assert.deepEqual(autoAcceptEdits.sandboxPolicy, {
        type: "workspaceWrite",
        writableRoots: ["/work/api"],
      });
      assert.deepEqual((yield* build("approval-required")).sandboxPolicy, { type: "readOnly" });
      assert.deepEqual((yield* build("full-access")).sandboxPolicy, { type: "dangerFullAccess" });
      // The folder list reaches the model without T3 Code's MCP tools.
      assert.deepEqual(Object.keys(autoAcceptEdits.additionalContext ?? {}), ["t3_code_workspace"]);
      assert.include(
        autoAcceptEdits.additionalContext?.["t3_code_workspace"]?.value,
        "- api (Git repository): /work/api",
      );
    }),
  );

  it.effect("sends the chosen cyber access program, else the model's default", () =>
    Effect.gen(function* () {
      const build = (value?: string, cyberAccess?: { defaultProgram: string | undefined }) =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-cyber",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            ...(value === undefined ? {} : { options: [{ id: "cyberAccessProgram", value }] }),
          },
          cyberAccess,
        });

      // Custom models offer no Cyber Access, so even an explicit choice is dropped.
      assert.notProperty(yield* build(), "cyberAccessProgram");
      assert.notProperty(yield* build("daybreakBlue"), "cyberAccessProgram");
      const daybreak = { defaultProgram: "daybreakBlue" };
      assert.equal((yield* build(undefined, daybreak)).cyberAccessProgram, "daybreakBlue");
      assert.equal((yield* build("standard", daybreak)).cyberAccessProgram, "standard");
      // An unread config leaves no default, but an explicit Standard still goes.
      const unknown = { defaultProgram: undefined };
      assert.notProperty(yield* build(undefined, unknown), "cyberAccessProgram");
      assert.equal((yield* build("standard", unknown)).cyberAccessProgram, "standard");
    }),
  );

  it.effect("sends MCP app model context as untrusted Codex context", () =>
    Effect.gen(function* () {
      const policy = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const appContext = [{ key: "mcp_app_todos_list_todos_item-1", text: "Filtered to overdue" }];
      const alone = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        appContext,
      });
      assert.deepEqual(alone.additionalContext, {
        "mcp_app_todos_list_todos_item-1": { kind: "untrusted", value: "Filtered to overdue" },
      });
      const withT3 = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        hasT3Mcp: true,
        appContext,
      });
      assert.deepEqual(withT3.additionalContext?.["mcp_app_todos_list_todos_item-1"], {
        kind: "untrusted",
        value: "Filtered to overdue",
      });
      assert.isDefined(withT3.additionalContext?.["t3_code_runtime"]);
    }),
  );
});

const requiredMcpFailure =
  "error creating thread: Fatal error: Failed to initialize session: required MCP servers failed to initialize: docs: MCP startup failed: HTTP status 401: answered-header; answered-body: x";
const requiredMcpFailureShown =
  "The required MCP server docs failed to start: MCP startup failed: HTTP status 401";

describe("CodexAdapterV2 native protocol logging", () => {
  it.effect("logs decoded app-server frames once with credentials redacted", () =>
    Effect.gen(function* () {
      const writes: Array<{
        readonly event: unknown;
        readonly threadId: ThreadId | null;
      }> = [];
      const logger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/events.log",
        write: (event, threadId) =>
          Effect.sync(() => {
            writes.push({ event, threadId });
          }),
        close: () => Effect.void,
      };
      const threadId = ThreadId.make("thread-1");
      const providerSessionId = ProviderSessionId.make("provider-session-1");
      const protocolLogger = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        nativeEventLogger: logger,
        providerSessionId,
      });

      assert.notEqual(protocolLogger, undefined);
      if (protocolLogger === undefined) {
        return;
      }

      const startThread = (requestId: number, appThreadId: string, nativeThreadId: string) =>
        Effect.gen(function* () {
          yield* protocolLogger({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              id: requestId,
              method: "thread/start",
              params: { config: { "shell_environment_policy.set.T3CODE_THREAD_ID": appThreadId } },
            },
          });
          yield* protocolLogger({
            direction: "incoming",
            stage: "decoded",
            payload: { id: requestId, result: { thread: { id: nativeThreadId } } },
          });
        });
      yield* protocolLogger({
        direction: "outgoing",
        stage: "decoded",
        payload: {
          id: 0,
          method: "thread/start",
          params: {
            config: {
              "mcp_servers.docs": {
                url: "https://docs.example.test/filled-url-key",
                http_headers: { "X-Key": "filled-header" },
              },
              "mcp_servers.notes": {
                command: "filled-command",
                args: ["--key", "filled-argument"],
                env: { KEY: "filled-variable" },
              },
            },
          },
        },
      });
      // A `${NAME}` in the address or the command line can hold a secret too.
      assert.notInclude(JSON.stringify(writes.splice(0)), "filled-");
      // What a server answered, and the sign-in pages it gave, can repeat a credential too.
      const answered = "HTTP status 401: answered-header answered-body";
      const frames: ReadonlyArray<["incoming" | "outgoing", unknown]> = [
        [
          "incoming",
          {
            method: "mcpServer/startupStatus/updated",
            params: { threadId: null, name: "docs", status: "failed", error: answered },
          },
        ],
        ["outgoing", { id: 10, method: "mcpServer/oauth/login", params: { name: "docs" } }],
        [
          "incoming",
          { id: 10, result: { authorizationUrl: "https://docs.test/?state=answered-state" } },
        ],
        ["outgoing", { id: 11, method: "mcpServer/oauth/login", params: { name: "docs" } }],
        ["incoming", { id: 11, error: { code: 1, message: answered, data: answered } }],
        [
          "incoming",
          {
            method: "mcpServer/oauthLogin/completed",
            params: { name: "docs", success: false, error: answered },
          },
        ],
      ];
      for (const [direction, payload] of frames) {
        yield* protocolLogger({ direction, stage: "decoded", payload });
      }
      const signInLog = JSON.stringify(writes.splice(0));
      assert.notInclude(signInLog, "answered-");
      assert.include(signInLog, "failed to start: HTTP status 401");
      // A required server that doesn't start fails the thread's own request instead.
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 12, error: { code: -32603, message: requiredMcpFailure, data: answered } },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 13, error: { code: -32600, message: "not logged in to Codex" } },
      });
      const requestLog = JSON.stringify(writes.splice(0));
      assert.notInclude(requestLog, "answered-");
      assert.include(requestLog, requiredMcpFailureShown);
      assert.include(requestLog, "not logged in to Codex");
      yield* startThread(1, "thread-1", "native-1");
      yield* startThread(2, "thread-2", "native-2");
      yield* protocolLogger({
        direction: "outgoing",
        stage: "decoded",
        payload: { id: 3, method: "turn/start", params: { threadId: "native-2" } },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 3, result: { turn: { id: "turn-2" } } },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 4, result: { userAgent: "codex/1.0.0" } },
      });
      assert.deepEqual(
        writes.splice(0).map((write) => write.threadId),
        ["thread-1", "thread-1", "thread-2", "thread-2", "thread-2", "thread-2", null],
      );

      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "thread/event",
          params: {
            threadId: "native-1",
            id: "evt-1",
            http_headers: {
              Authorization: "Bearer secret-codex-token",
              "X-Access-Key": "secret-access-key",
            },
            env: { AWS_ACCESS_KEY_ID: "secret-aws-key" },
            usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
          },
        },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "raw",
        payload:
          '{"method":"thread/event","params":{"http_headers":{"Authorization":"Bearer secret-codex-token"}}}\n',
      });

      assert.equal(writes.length, 1);
      assert.equal(writes[0]?.threadId, threadId);
      assert.deepEqual(writes[0]?.event, {
        provider: "codex",
        protocol: "codex.app-server",
        kind: "protocol",
        providerSessionId,
        event: {
          direction: "incoming",
          stage: "decoded",
          payload: {
            method: "thread/event",
            params: {
              threadId: "native-1",
              id: "evt-1",
              // A user MCP server's variables are hidden whatever they're called.
              http_headers: { Authorization: "[REDACTED]", "X-Access-Key": "[REDACTED]" },
              env: { AWS_ACCESS_KEY_ID: "[REDACTED]" },
              usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
            },
          },
        },
      });
    }),
  );
});

describe("CodexAdapterV2 rollback mapping", () => {
  it.effect("derives native rollback count from durable provider turns", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerThreadId = ProviderThreadId.make("provider-thread-codex-rollback");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: ProviderSessionId.make("provider-session-codex-rollback"),
        appThreadId: ThreadId.make("thread-codex-rollback"),
        ownerNodeId: null,
        nativeThreadRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: "native-thread-codex-rollback",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 3,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const providerTurn = (
        id: string,
        ordinal: number,
        status: OrchestrationV2ProviderTurn["status"],
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(id),
        providerThreadId,
        nodeId: NodeId.make(`node-${id}`),
        runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
        nativeTurnRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: `native-${id}`,
          strength: "strong",
        },
        ordinal,
        status,
        startedAt: now,
        completedAt: status === "running" || status === "pending" ? null : now,
      });
      const firstTurn = providerTurn("provider-turn-first", 1, "completed");
      const secondTurn = providerTurn("provider-turn-second", 2, "completed");
      const runningTurn = providerTurn("provider-turn-running", 3, "running");
      const interruptedTurn = providerTurn("provider-turn-interrupted", 4, "interrupted");
      const goalCommandTurn = {
        ...providerTurn("provider-turn-goal-command", 5, "completed"),
        nativeTurnRef: null,
      };

      const numTurns = yield* CodexAdapterV2.resolveCodexRollbackTurnCount({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-first"),
          appRunOrdinal: 1,
          providerTurn: firstTurn,
        },
        providerThreadTurns: [goalCommandTurn, interruptedTurn, runningTurn, secondTurn, firstTurn],
      });

      assert.equal(numTurns, 2);
    }),
  );
});

describe("CodexAdapterV2 fork boundary", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-codex-fork-boundary");
  const makeProviderThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
    id: providerThreadId,
    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: ProviderSessionId.make("provider-session-codex-fork-boundary"),
    appThreadId: ThreadId.make("thread-codex-fork-boundary"),
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CodexAdapterV2.CODEX_DRIVER_KIND,
      nativeId: "native-thread-codex-fork-boundary",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });
  const makeProviderTurn = (
    id: string,
    ordinal: number,
    nativeId: string | null,
    now: DateTime.Utc,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(id),
    providerThreadId,
    nodeId: NodeId.make(`node-${id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
    nativeTurnRef:
      nativeId === null
        ? { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId, strength: "strong" },
    ordinal,
    status: "completed",
    startedAt: now,
    completedAt: now,
  });

  it.effect("resolves the selected provider turn to an inclusive native fork boundary", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, "native-turn-first", now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, {
        lastTurnId: "native-turn-first",
        rollbackTurnCount: 0,
      });
    }),
  );

  it.effect("keeps the rollback-count fallback when the boundary turn lacks a native id", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, null, now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, { lastTurnId: undefined, rollbackTurnCount: 1 });
    }),
  );
});

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CHATGPT_SHARING_LIMIT_MESSAGE =
  "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const T3_THREAD_ENV_KEY = "shell_environment_policy.set.T3CODE_THREAD_ID";
const threadEnvOf = (params: unknown) =>
  Predicate.hasProperty(params, "config") && Predicate.hasProperty(params.config, T3_THREAD_ENV_KEY)
    ? params.config[T3_THREAD_ENV_KEY]
    : undefined;

const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

function codexReplayPreamble(input: {
  readonly codexVersion?: string;
  readonly clientUserMessageId?: string;
  readonly backgroundCompaction?: boolean;
  readonly mcpToolRefresh?: boolean;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  readonly sentPrompt?: string;
  readonly effort?: string;
  readonly interactionMode?: "plan" | "default";
  readonly turnPolicy?: Pick<
    typeof CodexClient.V2TurnStartParams.Type,
    "approvalPolicy" | "sandboxPolicy"
  >;
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "syy3code", title: "syy3code", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: `syy3code Beta/${input.codexVersion ?? "0.156.1"}`,
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: {
          config: {
            ...CodexAdapterV2.CODEX_THREAD_CONFIG,
            ...(input.mcpToolRefresh ? { "features.mcp_tool_list_changed": true } : {}),
            ...(input.backgroundCompaction ? { "features.async_compaction": true } : {}),
            ...(input.mcpToolRefresh || input.backgroundCompaction
              ? { suppress_unstable_features_warning: true }
              : {}),
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            projectId: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          ...(input.clientUserMessageId === undefined
            ? {}
            : { clientUserMessageId: input.clientUserMessageId }),
          input: [{ type: "text", text: input.sentPrompt ?? input.prompt }],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
          summary: "auto",
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          collaborationMode: {
            mode: input.interactionMode ?? "default",
            settings: {
              model: "gpt-5.4",
              ...(input.effort === undefined ? {} : { reasoning_effort: input.effort }),
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

/**
 * Every turn/start follows a config/read, and a thread's first turn on a connection names it
 * unless the transcript names it itself. A thread start, resume or fork follows a config/read
 * unless it retries a failed request. A transcript can read config itself. Inserts those
 * exchanges and shifts later client ids.
 */
function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
  threadName = CODEX_TEST_THREAD_TITLE,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let namedThreads = new Set<unknown>();
  let transcriptReads = 0;
  let previousOutbound: { readonly method: string; readonly id: number } | undefined;
  let failedMethod: string | undefined;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        namedThreads = new Set();
      }
      if (frame.method === "thread/name/set") namedThreads.add(params.threadId);
      const exchanges: Array<readonly [string, unknown, unknown]> = [];
      const isThreadRequest =
        frame.method === "thread/start" ||
        frame.method === "thread/resume" ||
        frame.method === "thread/fork";
      if (frame.method === "config/read") transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previousOutbound?.method !== "thread/unarchive"
      ) {
        exchanges.push([
          "config/read",
          { ...(params.cwd === undefined ? {} : { cwd: params.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (frame.method === "turn/start") {
        if (!namedThreads.has(params.threadId)) {
          namedThreads.add(params.threadId);
          exchanges.push(["thread/name/set", { threadId: params.threadId, name: threadName }, {}]);
        }
        if (transcriptReads > 0) transcriptReads -= 1;
        else {
          exchanges.push([
            "config/read",
            { cwd: params.cwd, includeLayers: false },
            { config: {}, origins: {} },
          ]);
        }
      }
      for (const [method, requestParams, response] of exchanges) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: method,
            frame: { id, method, params: requestParams },
          },
          { type: "emit_inbound", label: method, frame: { id, result: response } },
        );
        offset += 1;
      }
      previousOutbound = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previousOutbound?.id && "error" in frame) {
      failedMethod = previousOutbound.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

function withConfigReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  threadName?: string,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeTurnStart(transcript.entries, threadName) };
}

function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

describe("CodexAdapterV2 process exit", () => {
  it.effect.each([
    { exit: "numeric", active: false },
    { exit: "SIGKILL", active: false },
    { exit: "numeric", active: true },
    { exit: "SIGKILL", active: true },
  ] as const)("retires the shared session after $exit (active turn: $active)", ({ exit, active }) =>
    Effect.gen(function* () {
      const scenario = `process-exit-${exit}-${active}`;
      const nativeThreadId = `native-${scenario}`;
      const nativeTurnId = `turn-${scenario}`;
      const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const emit = (frame: unknown) =>
        Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
      const outputEnded = yield* Deferred.make<void>();
      const turnStarted = yield* Deferred.make<void>();
      const turnCompleted = yield* Deferred.make<void>();
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const preamble = withConfigReadBeforeTurnStart(
        codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
      );
      const terminationError =
        exit === "numeric"
          ? new CodexError.CodexAppServerProcessExitedError({ code: 17, pid: 52 })
          : new CodexError.CodexAppServerTransportError({
              operation: "read-process-exit-status",
              pid: 52,
              cause: PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "exitCode",
                cause: new Error("Process terminated by SIGKILL"),
              }),
            });
      const client = yield* CodexClient.make(
        Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.fromQueue(input),
          stdout: () =>
            Sink.forEach((chunk: string | Uint8Array) =>
              Effect.gen(function* () {
                const frame = JSON.parse(
                  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                ) as { readonly id?: number; readonly method: string };
                const response = preamble.find(
                  (entry) =>
                    entry.type === "emit_inbound" &&
                    entry.label === frame.method &&
                    Predicate.isObject(entry.frame) &&
                    "id" in entry.frame,
                );
                if (response?.type === "emit_inbound" && Predicate.isObject(response.frame)) {
                  yield* emit({ ...response.frame, id: frame.id });
                }
              }),
            ).pipe(Sink.ensuring(Deferred.succeed(outputEnded, undefined))),
          stderr: () => Sink.drain,
        }),
        {},
        Effect.succeed(terminationError),
      );
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
          Effect.orDie,
        ),
      });
      const threadId = ThreadId.make(`thread-${scenario}`);
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`session-${scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const eventReader = yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "provider_turn.updated" && event.providerTurn.status === "running"
                ? Deferred.succeed(turnStarted, undefined)
                : event.type === "turn.terminal"
                  ? Deferred.succeed(turnCompleted, undefined)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      yield* runtime.startTurn(
        makeCodexTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "work",
        }),
      );
      yield* emit({
        method: "turn/started",
        params: {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
        },
      });
      yield* Deferred.await(turnStarted);
      if (!active) {
        yield* emit({
          method: "turn/completed",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
          },
        });
        yield* Deferred.await(turnCompleted);
        assert.isTrue(
          events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
        );
      }

      yield* Queue.end(input);
      // Output closes only after the protocol records the process termination.
      yield* Deferred.await(outputEnded);
      const rpcError = yield* client.request("thread/list", {}).pipe(Effect.flip);
      assert.strictEqual(rpcError, terminationError);
      // Without the fix the stream never ends, so this waits until the project timeout.
      const readerExit = yield* Fiber.await(eventReader);
      // A failure, not a clean end, carries the Codex error into the session's lastError.
      assert.isTrue(
        Exit.isFailure(readerExit) &&
          isProviderAdapterEventStreamError(Cause.squash(readerExit.cause)),
        "the session manager must receive process death so it can retire the shared process",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("retries SDK loading before tracking the app-server as a running agent", () => {
    let runningAgents = 0;
    const factoryLayer = CodexAdapterV2.layerAppServerClientFactory.pipe(
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.mock(PortScanner.PortDiscovery)({
          trackAgent: () => {
            runningAgents += 1;
            return () => {
              runningAgents -= 1;
            };
          },
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
          native: undefined,
          canonical: undefined,
        }),
      ),
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(999_999_999),
                exitCode: Effect.never,
                exitStatus: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const factory = yield* CodexAdapterV2.CodexAppServerClientFactory;
      using load = vi.spyOn(ProviderSdkImports, "loadCodexAppServerClient");
      const importFailure = new Error("SDK unavailable");
      load.mockRejectedValueOnce(importFailure);
      const open = factory.open({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        threadId: ThreadId.make("thread-codex-agent"),
        providerSessionId: ProviderSessionId.make("session-codex-agent"),
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
      });
      const error = yield* Effect.scoped(open).pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.strictEqual(error.cause, importFailure);
      assert.equal(runningAgents, 0);
      yield* Effect.scoped(
        open.pipe(Effect.tap(() => Effect.sync(() => assert.equal(runningAgents, 1)))),
      );
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(factoryLayer));
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "notices when the file its running program came from is replaced",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "codex-program-" });
        const program = path.join(directory, "codex");
        const update = path.join(directory, "update");
        // Any long-running program will do; only the name of its file has to be Codex's.
        const install = Effect.fnUntraced(function* (file: string) {
          yield* fileSystem.copyFile(process.execPath, file);
          yield* fileSystem.chmod(file, 0o755);
        });
        yield* install(program);
        const factoryLayer = CodexAdapterV2.layerAppServerClientFactory.pipe(
          Layer.provide(Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => {} })),
          Layer.provide(
            Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
              native: undefined,
              canonical: undefined,
            }),
          ),
          Layer.provide(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                spawner.spawn(ChildProcess.make(program, ["-e", "process.stdin.resume()"])),
              ),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const factory = yield* CodexAdapterV2.CodexAppServerClientFactory;
          const open = factory.open({
            instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
            threadId: ThreadId.make("thread-codex-program"),
            providerSessionId: ProviderSessionId.make("session-codex-program"),
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            settings: { ...DEFAULT_CODEX_SETTINGS, binaryPath: program },
            environment: {},
          });
          const client = yield* open;
          const replaced = yield* client.watchProgram!;
          assert.isFalse(yield* replaced);
          // Mid-update there is no file to start, so the running program stays in use.
          yield* fileSystem.remove(program);
          assert.isFalse(yield* replaced);
          assert.isFalse(yield* yield* client.watchProgram!);
          yield* install(update);
          yield* fileSystem.rename(update, program);
          assert.isTrue(yield* replaced);
          // Looked up only after the update, the running program is already marked as deleted.
          assert.isTrue(yield* yield* client.watchProgram!);
          const reopened = yield* open;
          assert.isFalse(yield* yield* reopened.watchProgram!);
        }).pipe(Effect.provide(factoryLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops the app-server's systemd scope once its session closes", () => {
    const stoppedUnits: Array<string> = [];
    const agentScope: AgentScopeShape = {
      wrap: ({ command, args }) =>
        Effect.succeed({ command, args, unit: "t3code-codex-test.scope" }),
      oomKilled: () => Effect.succeed(false),
      stop: (unit) => Effect.sync(() => void stoppedUnits.push(unit)),
      hold: () => Effect.void,
      kill: () => Effect.succeed(false),
      controlGroups: Effect.undefined,
      clear: () => Effect.void,
    };
    const factoryLayer = CodexAdapterV2.layerAppServerClientFactory.pipe(
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => {} })),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
          native: undefined,
          canonical: undefined,
        }),
      ),
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(999_999_998),
                exitCode: Deferred.await(exited),
                exitStatus: Effect.map(Deferred.await(exited), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
                kill: () => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const factory = yield* CodexAdapterV2.CodexAppServerClientFactory;
      yield* Effect.scoped(
        factory.open({
          instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          threadId: ThreadId.make("thread-codex-scope"),
          providerSessionId: ProviderSessionId.make("session-codex-scope"),
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
        }),
      );
      // A daemon the agent detached with setsid stays in this scope after the app-server exits.
      assert.deepStrictEqual(stoppedUnits, ["t3code-codex-test.scope"]);
    }).pipe(Effect.provide(factoryLayer), Effect.provideService(AgentScope, agentScope));
  });
});

describe("CodexAdapterV2 sessions", () => {
  it.effect(
    "a linked instance opens one session per thread, so each keeps its gateway routing",
    () =>
      Effect.gen(function* () {
        const sharesSessions = (linkedToInferenceServer: boolean) =>
          Effect.gen(function* () {
            const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
              instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
              settings: DEFAULT_CODEX_SETTINGS,
              environment: {},
              linkedToInferenceServer,
              clientFactory: { open: () => Effect.die("unused") },
              digest: yield* Digest.Digest,
              fileSystem: yield* FileSystem.FileSystem,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("linked").pipe(
                Effect.orDie,
              ),
            });
            const capabilities = yield* adapter.getCapabilities();
            return capabilities.sessions.supportsMultipleProviderThreadsPerSession;
          });
        assert.isTrue(yield* sharesSessions(false));
        assert.isFalse(yield* sharesSessions(true));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect(
    "a local instance whose server is down refuses to open instead of using the cloud",
    () =>
      Effect.gen(function* () {
        let opened = 0;
        const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
          instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          linkedToInferenceServer: true,
          gateway: {
            resolution: Effect.succeed({
              managed: false,
              reason: "Inference server rtx is not ready.",
              local: true,
            }),
            forSession: () => Effect.undefined,
            forBackground: Effect.undefined,
            withoutGateway: Effect.succeed("Inference server rtx is not ready."),
          },
          clientFactory: {
            open: () =>
              Effect.sync(() => {
                opened++;
              }).pipe(Effect.andThen(Effect.die("a cloud session opened"))),
          },
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("local-down").pipe(
            Effect.orDie,
          ),
        });
        const error = yield* Effect.flip(
          adapter.openSession({
            threadId: ThreadId.make("thread-local-down"),
            providerSessionId: ProviderSessionId.make("session-local-down"),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        );
        assert.equal(error._tag, "ProviderAdapterOpenSessionError");
        assert.equal(opened, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});

describe("CodexAdapterV2 session initialize", () => {
  const openReplaySession = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    compatibility?: CodexAdapterV2.CodexAdapterV2Options["compatibility"],
  ) =>
    Effect.gen(function* () {
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      let initializeRequests = 0;
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        ...(compatibility === undefined ? {} : { compatibility }),
        clientFactory: {
          open: (openInput) =>
            Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
              Effect.flatMap((context) =>
                Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context)),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    request: (method, params) =>
                      Effect.sync(() => {
                        if (method === "initialize") initializeRequests++;
                      }).pipe(Effect.andThen(client.request(method, params))),
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                    providerSessionId: openInput.providerSessionId,
                    cause,
                  }),
              ),
            ),
        },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(transcript.scenario).pipe(
          Effect.orDie,
        ),
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make(`thread-${transcript.scenario}`),
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      return {
        ensureThread: (threadId: string) =>
          runtime.ensureThread({
            threadId: ThreadId.make(threadId),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        initializeRequests: () => initializeRequests,
        runtime,
        events: runtime.events,
      };
    });

  const replayPreamble = (nativeThreadId: string) =>
    codexReplayPreamble({ nativeThreadId, nativeTurnId: "unused", prompt: "unused" });

  it.effect("sends one initialize when two threads start on a fresh session at once", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      // Codex rejects a second initialize; the replay permits one handshake.
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "concurrent-initialize",
          entries: [
            ...replayPreamble("concurrent-first").slice(0, 3),
            ...[2, 3].flatMap((id): Array<CodexReplay.CodexAppServerReplayEntry> => [
              {
                type: "expect_outbound",
                label: "config/read",
                frame: { id, method: "config/read", params: { includeLayers: false } },
              },
              {
                type: "emit_inbound",
                label: "config/read",
                frame: { id, result: { config: {}, origins: {} } },
              },
            ]),
            ...replayPreamble("concurrent-first")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 4)),
            ...replayPreamble("concurrent-second")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 5)),
          ],
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const first = yield* session
        .ensureThread("thread-concurrent-first")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      const second = yield* session
        .ensureThread("thread-concurrent-second")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThreads = [yield* Fiber.join(first), yield* Fiber.join(second)];
      assert.equal(session.initializeRequests(), 1);
      assert.sameMembers(
        providerThreads.map((providerThread) => providerThread.nativeThreadRef?.nativeId),
        ["concurrent-first", "concurrent-second"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #16260 one-shot initializers raced; a failed handshake must be retried
  it.effect("retries initialize after a failed handshake", () =>
    Effect.gen(function* () {
      const preamble = replayPreamble("initialize-retry");
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...preamble.slice(0, 1),
        {
          type: "emit_inbound",
          label: "initialize",
          frame: { id: 1, error: { code: -32603, message: "Codex is not ready." } },
        },
        ...preamble.slice(0, 2).map((entry) => withReplayRequestId(entry, 2)),
        ...preamble.slice(2, 3),
        ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
      ];
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({ scenario: "initialize-retry", entries }),
      );

      const failure = yield* session.ensureThread("thread-initialize-retry").pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterEnsureThreadError");
      const providerThread = yield* session.ensureThread("thread-initialize-retry");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-retry");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("refuses to open a session on a Codex version marked broken", () =>
    Effect.gen(function* () {
      const [initialize] = replayPreamble("broken-version");
      const failure = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "broken-version",
          entries: [
            initialize!,
            {
              type: "emit_inbound",
              label: "initialize",
              frame: {
                id: 1,
                result: {
                  userAgent:
                    "syy3code Beta/0.144.3 (Mac OS 15.5.0; x86_64) unknown (syy3code; 0.1.5)",
                  codexHome: "/tmp/codex-home",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            },
          ],
        }),
        undefined,
        (version) =>
          Effect.succeed(
            resolveProviderCompatibility(
              ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
              CodexAdapterV2.CODEX_DRIVER_KIND,
              version,
            ),
          ),
      ).pipe(Effect.flip);

      assert.instanceOf(failure, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.instanceOf(failure.cause, ProviderSetupError);
      assert.equal(
        failure.cause.message,
        "Codex 0.144.3 does not work with this syy3code release. Update Codex to >=0.159.0, then retry.",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("fails the open when initialize never answers during open", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const opened = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-hung-open",
          entries: replayPreamble("initialize-hung-open").slice(0, 2),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : Effect.void,
        () => Effect.die("initialize never answers"),
      ).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      yield* TestClock.adjust("30 seconds");

      // The session manager discards a session whose open fails.
      assert.instanceOf(yield* Fiber.join(opened), ProviderAdapter.ProviderAdapterOpenSessionError);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("retires the shared session when initialize never answers", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-hung",
          entries: replayPreamble("initialize-hung").slice(0, 2),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : Effect.void,
      );
      const eventsExit = yield* Stream.runDrain(session.events).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );

      const ensured = yield* session
        .ensureThread("thread-initialize-hung")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      const waiting = yield* session
        .ensureThread("thread-initialize-hung-waiting")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("30 seconds");

      assert.equal((yield* Fiber.join(ensured))._tag, "ProviderAdapterEnsureThreadError");
      // A waiter fails at once instead of re-sending initialize to the hung app-server.
      assert.equal((yield* Fiber.join(waiting))._tag, "ProviderAdapterEnsureThreadError");
      assert.equal(session.initializeRequests(), 1);
      // The session manager retires a session whose event stream fails.
      const exit = yield* Fiber.join(eventsExit);
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("completes the handshake after a caller is interrupted mid-initialize", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      const preamble = replayPreamble("initialize-interrupted");
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-interrupted",
          entries: [
            ...preamble.slice(0, 2),
            ...preamble.slice(0, 1).map((entry) => withReplayRequestId(entry, 2)),
            {
              type: "emit_inbound",
              label: "initialize-rejected",
              frame: { id: 2, error: { code: -32600, message: "Already initialized" } },
            },
            ...preamble.slice(2, 3),
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const interrupted = yield* session
        .ensureThread("thread-initialize-interrupted")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      yield* Fiber.interrupt(interrupted);
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThread = yield* session.ensureThread("thread-initialize-interrupted");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-interrupted");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // The no-op notification lands right after the request is written, so the
  // test advances the clock only once the app-server is known to be silent.
  const requestWritten: CodexReplay.CodexAppServerReplayEntry = {
    type: "emit_inbound",
    label: "request-written",
    frame: { method: "t3/test/requestWritten", params: {} },
  };
  const awaitRequestWritten =
    (written: Deferred.Deferred<void>) =>
    (
      entry: Parameters<
        NonNullable<CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"]>
      >[0],
    ) =>
      entry.label === "request-written" ? Deferred.succeed(written, undefined) : Effect.void;
  const UNANSWERED_REQUEST_BUDGET = "5 minutes";
  // ProviderTurnStartService skips retries and fresh-thread fallback on this tag.
  const failedOnDeadline = (exit: Exit.Exit<unknown, unknown>): boolean => {
    if (!Exit.isFailure(exit)) return false;
    let error: unknown = Cause.squash(exit.cause);
    while (Predicate.hasProperty(error, "cause")) {
      if (Predicate.isTagged(error, "CodexAppServerUnresponsiveError")) return true;
      error = error.cause;
    }
    return Predicate.isTagged(error, "CodexAppServerUnresponsiveError");
  };

  // regression: #24300 a wedged shared app-server left thread/start pending and stayed ready
  it.effect("fails and retires a shared app-server that never answers thread/start", () =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "thread-start-unanswered",
          entries: [...replayPreamble("thread-start-unanswered").slice(0, 4), requestWritten],
        }),
        awaitRequestWritten(written),
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
        Effect.forkChild({ startImmediately: true }),
      );
      const ensured = yield* session
        .ensureThread("thread-start-unanswered")
        .pipe(
          Effect.exit,
          Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);

      const settled = yield* Fiber.join(ensured);
      assert.isTrue(
        Option.isSome(settled) && failedOnDeadline(settled.value),
        `ensureThread did not fail on the deadline within ${UNANSWERED_REQUEST_BUDGET} of an unanswered thread/start`,
      );
      const retired = yield* Fiber.join(events);
      assert.isTrue(
        Option.isSome(retired) && Exit.isFailure(retired.value),
        "session events did not fail after thread/start passed its deadline",
      );
      const refused = yield* Effect.exit(session.ensureThread("thread-start-after-retire"));
      const refusal = Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined;
      assert.isTrue(
        Predicate.hasProperty(refusal, "cause") &&
          Predicate.isTagged(refusal.cause, "CodexAppServerRetiredError"),
        "a retired app-server accepted a new thread",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const turnPreamble = codexReplayPreamble({
    nativeThreadId: "turn-start-unanswered",
    nativeTurnId: "turn-unanswered",
    prompt: "Hello",
  });
  // regression: #24300 a stopped shared app-server left a loaded thread's next turn pending forever
  it.effect.each([
    {
      method: "config/read",
      entries: [
        ...turnPreamble.slice(0, 5),
        {
          type: "expect_outbound",
          label: "thread/name/set",
          frame: {
            id: 3,
            method: "thread/name/set",
            params: { threadId: "turn-start-unanswered", name: CODEX_TEST_THREAD_TITLE },
          },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
        {
          type: "emit_inbound",
          label: "thread/name/set",
          frame: { id: 3, result: {} },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
        {
          type: "expect_outbound",
          label: "config/read",
          frame: {
            id: 4,
            method: "config/read",
            params: { cwd: "/workspace", includeLayers: false },
          },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
      ],
    },
    { method: "turn/start", entries: turnPreamble.slice(0, 6) },
  ])("fails a turn whose $method the shared app-server never answers", ({ entries }) =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "turn-start-unanswered",
          entries: [...entries, requestWritten],
        }),
        awaitRequestWritten(written),
      );
      const threadId = ThreadId.make("thread-turn-start-unanswered");
      const providerThread = yield* session.ensureThread(threadId);

      const outcome = yield* session.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("turn-start-unanswered-attempt"),
            text: "Hello",
          }),
        )
        .pipe(
          Effect.exit,
          Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);
      const settled = yield* Fiber.join(outcome);

      assert.isTrue(
        Option.isSome(settled),
        `startTurn was still waiting after ${UNANSWERED_REQUEST_BUDGET}`,
      );
      if (Option.isSome(settled)) {
        assert.isTrue(failedOnDeadline(settled.value), "startTurn did not fail on the deadline");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );
});

describe("CodexAdapterV2 post-settle continuation", () => {
  // The harness notifies after every recorded event or continuation, so a wait
  // re-checks exactly when the state it reads changes. Subscribing before the
  // first check means a change that lands in between is not lost.
  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });

  const makeCodexReplayHarness = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    onEvent: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<unknown> = () =>
      Effect.void,
    onRequest: (
      method: string,
      params: unknown,
    ) => Effect.Effect<void, CodexError.CodexAppServerError> = () => Effect.void,
    readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    onUsageLimits?: CodexAdapterV2.CodexAdapterV2Options["onUsageLimits"],
    promptSuggestions: Effect.Effect<boolean> = Effect.succeed(false),
    onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
    models?: CodexAdapterV2.CodexAdapterV2Options["models"],
    clientExtras: Pick<
      Effect.Success<ReturnType<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>>,
      "windowsShellThreads" | "watchProgram"
    > = {},
    backgroundCompaction: Effect.Effect<boolean> = Effect.succeed(false),
    runtimePolicy = CODEX_TEST_RUNTIME_POLICY,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
        transcript.scenario,
      ).pipe(Effect.orDie);
      const changes = yield* makeChangeSignal;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      const clientFactory: CodexAdapterV2.CodexAppServerClientFactoryShape = {
        open: (openInput) =>
          Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client) =>
                  withCodexReplayChildMetadata(client, transcript, readChildMetadata),
                ),
                Effect.map(
                  (client) =>
                    ({
                      ...client,
                      ...clientExtras,
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.request(method, params)),
                        ),
                      handleServerNotification: (method, handler) =>
                        client.handleServerNotification(method, (payload) =>
                          onNotification(method).pipe(Effect.andThen(handler(payload))),
                        ),
                      raw: {
                        ...client.raw,
                        request: (method, params) =>
                          onRequest(method, params).pipe(
                            Effect.andThen(client.raw.request(method, params)),
                          ),
                      },
                    }) satisfies CodexClient.CodexAppServerClient["Service"],
                ),
                Effect.provide(context),
              ),
            ),
          ),
      };
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory,
        ...(onUsageLimits ? { onUsageLimits } : {}),
        ...(models ? { models } : {}),
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator,
        serverConfig,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        watchCommandStops: (watcher) =>
          Effect.sync(() => {
            commandStopWatchers.push(watcher);
          }),
      });
      const threadId = ThreadId.make(`thread-${transcript.scenario}`);
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy,
        promptSuggestions,
        backgroundCompaction,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const firstTerminal = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(
            Effect.andThen(
              event.type === "turn.terminal"
                ? Deferred.succeed(firstTerminal, undefined)
                : Effect.void,
            ),
            Effect.andThen(changes.notify),
            Effect.andThen(onEvent(event)),
          ),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      const subagentUpdates = () =>
        events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "subagent.updated" }
          > => event.type === "subagent.updated",
        );
      return {
        runtime,
        providerThread,
        threadId,
        serverConfig,
        events,
        continuationRequests,
        commandStopWatchers,
        terminalEvents,
        subagentUpdates,
        hasPendingBackgroundWork,
        firstTerminal: Deferred.await(firstTerminal),
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
      };
    });

  it.effect.each([true, false])(
    "tells the user once when Codex was replaced while a turn ran (replaced=%s)",
    (replacedDuringTurn) =>
      Effect.gen(function* () {
        const replaced = yield* Ref.make(false);
        const nativeThreadId = "native-program-replaced-thread";
        const nativeTurnId = "native-program-replaced-turn";
        const turnEntries = (
          id: string,
          requestId: number,
        ): Array<CodexReplay.CodexAppServerReplayEntry> => {
          const preamble = codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: id,
            prompt: "Run a tool.",
          });
          const turnStart = preamble.findIndex(
            (entry) => entry.type !== "runtime_exit" && entry.label === "turn/start",
          );
          return [
            ...preamble.slice(0, requestId === 3 ? turnStart : 0),
            ...preamble
              .slice(turnStart)
              .map((entry) =>
                entry.type !== "runtime_exit" &&
                Predicate.isObject(entry.frame) &&
                "id" in entry.frame
                  ? { ...entry, frame: { ...entry.frame, id: requestId } }
                  : entry,
              ),
            {
              type: "emit_inbound",
              afterMs: 1_000,
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id, status: "completed" }),
                },
              },
            },
          ];
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-program-replaced",
            entries: [
              ...turnEntries(nativeTurnId, 3),
              ...turnEntries("native-program-replaced-next-turn", 4),
            ],
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { watchProgram: Effect.succeed(Ref.get(replaced)) },
        );
        assert.isFalse(yield* harness.runtime.programReplaced!);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-program-replaced"),
            text: "Run a tool.",
          }),
        );
        yield* Ref.set(replaced, replacedDuringTurn);
        assert.equal(yield* harness.runtime.programReplaced!, replacedDuringTurn);
        yield* TestClock.adjust("1 second");
        yield* harness.awaitTerminal(1);
        // Other threads' work can keep the replaced process in use for the next turn.
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-program-replaced-next"),
            text: "Run a tool.",
          }),
          providerTurnOrdinal: 2,
        });
        yield* TestClock.adjust("1 second");
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed", "completed"],
        );
        const notices = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [[event.turnItem.title, event.turnItem.message, event.turnItem.level]]
            : [],
        );
        assert.deepEqual(
          notices,
          replacedDuringTurn ? [["Codex was updated", CODEX_UPDATED_NOTICE, "warning"]] : [],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("keeps the shared Windows job alive only while a thread's shell worker remains", () =>
    Effect.gen(function* () {
      const nativeThreadId = "native-windows-worker-thread";
      const workers = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-windows-shell-workers",
          entries: codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "turn-windows-worker",
            prompt: "start a worker",
          }),
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { windowsShellThreads: Ref.get(workers) },
      );
      yield* Ref.set(workers, ["another-runtime"]);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      yield* Ref.set(workers, [nativeThreadId]);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      yield* Ref.set(workers, []);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { serverName: "t3-code", asked: true, expected: { own: true } },
    { serverName: "t3-code-direct", asked: true, expected: { own: true } },
    // A server T3 Code did not register, or a request T3 Code did not make: named as ever.
    { serverName: "deploys", asked: true, expected: { own: false } },
    { serverName: "t3-code", asked: false, expected: { own: false } },
  ] as const)(
    "shows an approval from $serverName (asked by T3 Code: $asked) as T3 Code's own: $expected.own",
    ({ serverName, asked, expected }) =>
      Effect.gen(function* () {
        const nativeThreadId = "own-approval-thread";
        const nativeTurnId = "own-approval-turn";
        const prompt = "Open a pull request.";
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `own-approval-${serverName}-${asked}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt,
                turnPolicy: {
                  approvalPolicy: "on-request",
                  sandboxPolicy: { type: "workspaceWrite" },
                },
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName,
                    mode: "form",
                    message,
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: {} } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const ownAsked = asked
          ? yield* sessions.recordApprovalRequest(harness.threadId, { message, pushHooks })
          : undefined;
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("own-approval-attempt"),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
        });
        const request = yield* Queue.take(pending);
        const card = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        const item = card?.type === "turn_item.updated" ? card.turnItem : undefined;
        assert.deepInclude(item, { prompt: message });
        if (expected.own) {
          assert.deepInclude(item, { pushHooks });
          assert.notProperty(item, "appName");
        } else {
          assert.deepInclude(item, { appName: serverName });
          assert.notProperty(item, "pushHooks");
        }
        if (ownAsked !== undefined) {
          assert.notProperty(
            yield* sessions.findApprovalRequest(harness.threadId, message),
            "approved",
          );
        }
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        yield* harness.firstTerminal;
        // What the person answered in the app stays with the request T3 Code made, and with
        // no other: a request under T3's server name that T3 Code did not make gets none.
        if (ownAsked !== undefined) {
          const kept = yield* sessions.takeApprovalRequest(harness.threadId, ownAsked);
          if (expected.own) assert.deepInclude(kept, { approved: true });
          else assert.notProperty(kept, "approved");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each(["plan", "default"] as const)(
    "shows what T3 Code's own tool asks to the person in a Full access turn (%s mode)",
    (interactionMode) =>
      Effect.gen(function* () {
        const nativeThreadId = "own-approval-full-access-thread";
        const nativeTurnId = "own-approval-full-access-turn";
        const prompt = "Open a pull request.";
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `own-approval-full-access-${interactionMode}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt, interactionMode }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName: "t3-code",
                    mode: "form",
                    message,
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              { type: "expect_outbound", frame: { id: 0, result: { action: "decline" } } },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const ownAsked = yield* sessions.recordApprovalRequest(harness.threadId, {
          message,
          pushHooks,
        });
        // Another call's request, answered while this one waits, leaves this one T3 Code's own.
        const answered = yield* sessions.recordApprovalRequest(harness.threadId, {
          message: "Push docs and run this repository's hook file .husky/pre-push?",
        });
        yield* sessions.forgetApprovalRequest(harness.threadId, answered);
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`own-approval-full-access-${interactionMode}-attempt`),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: {
            ...turnInput.runtimePolicy,
            runtimeMode: "full-access",
            interactionMode,
          },
        });
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(
            Effect.andThen(Effect.die("T3 Code's own request was answered without the person")),
          ),
        );
        const card = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.deepInclude(card?.type === "turn_item.updated" ? card.turnItem : undefined, {
          prompt: message,
          pushHooks,
        });
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "decline",
        });
        yield* harness.firstTerminal;
        assert.deepInclude(yield* sessions.takeApprovalRequest(harness.threadId, ownAsked), {
          approved: false,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { runtimeMode: "full-access", turnIdKind: "present" },
    { runtimeMode: "auto-accept-edits", turnIdKind: "null" },
  ] as const)(
    "handles MCP access approvals in $runtimeMode with a $turnIdKind turn id",
    ({ runtimeMode, turnIdKind }) =>
      Effect.gen(function* () {
        const nativeThreadId = "mcp-approval-thread";
        const nativeTurnId = "mcp-approval-turn";
        const prompt = "Read the dashboard in Chrome.";
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `mcp-approval-${turnIdKind}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt,
                ...(runtimeMode === "full-access"
                  ? {}
                  : {
                      turnPolicy: {
                        approvalPolicy: "on-request",
                        sandboxPolicy: { type: "workspaceWrite" },
                      },
                    }),
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: turnIdKind === "null" ? null : nativeTurnId,
                    serverName: "browser",
                    mode: "form",
                    message: "Allow ChatGPT to use Google Chrome?",
                    requestedSchema: {
                      type: "object",
                      properties: { approval: { type: "string", enum: ["once", "always"] } },
                      required: ["approval"],
                    },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: { approval: "once" } } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`mcp-approval-${turnIdKind}-attempt`),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode },
        });
        if (runtimeMode === "full-access") {
          const request = yield* Effect.raceFirst(
            harness.firstTerminal.pipe(Effect.as(undefined)),
            Queue.take(pending),
          );
          assert.isUndefined(request, "Full access must not wait for an MCP approval");
          assert.deepEqual(
            harness.terminalEvents().map((event) => event.status),
            ["completed"],
          );
          return;
        }
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(Effect.andThen(Effect.die("MCP approval was not presented"))),
        );
        assert.equal(request.kind, "mcp-elicitation");
        const approvals = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === request.id
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          approvals.map((approval) => [approval.threadId, approval.appName, approval.prompt]),
          [[harness.threadId, "Google Chrome", "Allow ChatGPT to use Google Chrome?"]],
        );
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("remembers a T3 tool for its project only, until the approval is revoked", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const project = ProjectId.make("project-approved");
      const approval = {
        projectId: project,
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        server: "t3-code-direct",
        tool: "delegate_task",
      } as const;
      /** One turn in a new thread that calls a T3 tool: the choices it showed, or null. */
      const call = Effect.fnUntraced(function* (
        scenario: string,
        decision: "accept" | "acceptAlways",
        options: {
          projectId?: ProjectId;
          tool?: string;
          t3Mcp?: boolean;
          toolParams?: Schema.Json;
        } = {},
      ) {
        const nativeThreadId = `native-${scenario}`;
        const nativeTurnId = `turn-${scenario}`;
        const tool = options.tool ?? approval.tool;
        if (options.t3Mcp !== false) {
          yield* sessions.set({
            environmentId: EnvironmentId.make("environment-approvals"),
            threadId: ThreadId.make(`thread-${scenario}`),
            providerSessionId: `provider-session-${scenario}`,
            providerInstanceId: approval.instanceId,
            endpoint: "http://127.0.0.1:43123/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: true,
          });
        }
        const runtimePolicy = {
          ...CODEX_TEST_RUNTIME_POLICY,
          runtimeMode: "auto-accept-edits" as const,
        };
        const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId,
          codexInput: [{ type: "text", text: "Delegate it." }],
          runtimePolicy,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          hasT3Mcp: options.t3Mcp !== false,
        });
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Delegate it.",
        });
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...preamble.slice(0, 5),
              { type: "expect_outbound", frame: { id: 3, method: "turn/start", params } },
              ...preamble.slice(6),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName: approval.server,
                    mode: "form",
                    message: `Allow the ${approval.server} MCP server to run tool "${tool}"?`,
                    _meta: {
                      codex_approval_kind: "mcp_tool_call",
                      tool_name: tool,
                      persist: ["session", "always"],
                      ...(options.toolParams === undefined
                        ? {}
                        : { tool_params: options.toolParams }),
                    },
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: {} } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "Delegate it.",
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          appThread: { ...turnInput.appThread, projectId: options.projectId ?? project },
          runtimePolicy,
        });
        const request = yield* Effect.raceFirst(
          harness.firstTerminal.pipe(Effect.as(null)),
          Queue.take(pending),
        );
        const items = () =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" ? [event.turnItem] : [],
          );
        if (request === null) return { always: null, notices: [] };
        const card = items().findLast((item) => item.type === "approval_request");
        yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
        yield* harness.firstTerminal;
        return {
          always: card?.options?.find((option) => option.decision === "acceptAlways"),
          notices: items().flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
        };
      });
      const always = {
        decision: "acceptAlways",
        label: "Always allow in this project",
        warning: "Allows every future call to this tool, whatever its arguments.",
        scope: "project",
      } as const;

      // An argument named like the app's name hides the choice, so an answer that picks it anyway
      // approves this call only.
      const hidden = yield* call("hidden", "acceptAlways", { toolParams: { app: { id: 1 } } });
      assert.isUndefined(hidden.always);
      assert.isEmpty((yield* serverSettings.getSettings).codexMcpToolApprovals);

      assert.deepEqual(yield* call("first", "acceptAlways"), { always, notices: [] });
      assert.deepEqual((yield* serverSettings.getSettings).codexMcpToolApprovals, [approval]);
      assert.isNull((yield* call("remembered", "accept")).always);

      const elsewhere = { projectId: ProjectId.make("project-other") };
      assert.deepEqual((yield* call("other-project", "accept", elsewhere)).always, always);
      const otherTool = { tool: "t3_thread_wait" };
      assert.deepEqual((yield* call("other-tool", "accept", otherTool)).always, always);
      // Without T3's servers in the thread, one of that name is the user's own.
      assert.isUndefined((yield* call("own-server", "accept", { t3Mcp: false })).always);

      yield* serverSettings.updateSettings({ revokeCodexMcpToolApprovals: [approval] });
      assert.deepEqual((yield* call("revoked", "accept")).always, always);
      assert.isEmpty((yield* serverSettings.getSettings).codexMcpToolApprovals);

      // An approval saved before the tool's rename holds for its name now, and one revoke ends both.
      const renamed = { ...approval, tool: "notify_user" };
      yield* serverSettings.updateSettings({ rememberCodexMcpToolApproval: renamed });
      for (const tool of ["syy3_notify_user", "notify_user"]) {
        assert.isNull((yield* call(`renamed-${tool}`, "accept", { tool })).always);
      }
      assert.deepEqual((yield* serverSettings.getSettings).codexMcpToolApprovals, [renamed]);
      yield* serverSettings.updateSettings({
        revokeCodexMcpToolApprovals: [{ ...renamed, tool: "syy3_notify_user" }],
      });
      for (const tool of ["syy3_notify_user", "notify_user"]) {
        assert.deepEqual((yield* call(`revoked-${tool}`, "accept", { tool })).always, always);
      }

      const unsaved = yield* call("unsaved", "acceptAlways").pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...serverSettings,
          updateSettings: () =>
            Effect.fail(new ServerSettingsError({ operation: "write-file", settingsPath: "test" })),
        }),
      );
      assert.lengthOf(unsaved.notices, 1);
      assert.include(unsaved.notices[0], "delegate_task");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "dangerous command", networkApprovalContext: undefined, asks: false },
    {
      name: "managed-network command",
      networkApprovalContext: { host: "example.com", protocol: "https" },
      asks: true,
    },
  ] as const)("full access asks about a $name: $asks", ({ networkApprovalContext, asks }) =>
    Effect.gen(function* () {
      const nativeThreadId = "command-approval-thread";
      const nativeTurnId = "command-approval-turn";
      const prompt = "Clean node_modules.";
      const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "full-access-command-approval",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method: "item/commandExecution/requestApproval",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  itemId: "exec-rm",
                  command: "/bin/bash -lc 'rm -rf ./node_modules'",
                  startedAtMs: 0,
                  ...(networkApprovalContext === undefined ? {} : { networkApprovalContext }),
                },
              },
            },
            ...(asks
              ? []
              : ([
                  { type: "expect_outbound", frame: { id: 0, result: { decision: "accept" } } },
                  {
                    type: "emit_inbound",
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                      },
                    },
                  },
                ] as const)),
          ],
        }),
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(pending, event.runtimeRequest)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("command-approval-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "full-access" },
      });
      const request = yield* Effect.raceFirst(
        harness.firstTerminal.pipe(Effect.as(undefined)),
        Queue.take(pending),
      );
      assert.equal(request?.kind, asks ? "command" : undefined);
      if (!asks) {
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["native", "ordinary", "restart"] as const)(
    "resumes Codex without a prompt only for an existing conversation (%s)",
    (mode) =>
      Effect.gen(function* () {
        const nativeThreadId = `resume-${mode}`;
        const nativeTurnId = `resume-turn-${mode}`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "Hello",
        });
        if (mode === "restart") {
          // A restart continuation reads the goal before its turn, so a goal turn cannot run under it.
          const isTurnStart = (entry: CodexReplay.CodexAppServerReplayEntry) =>
            entry.type !== "runtime_exit" && entry.label === "turn/start";
          const turn = preamble
            .splice(preamble.findIndex(isTurnStart))
            .map((entry) => (isTurnStart(entry) ? withReplayRequestId(entry, 4) : entry));
          preamble.push(
            {
              type: "expect_outbound",
              label: "thread/goal/get",
              frame: { id: 3, method: "thread/goal/get", params: { threadId: nativeThreadId } },
            },
            {
              type: "emit_inbound",
              label: "thread/goal/get",
              frame: { id: 3, result: { goal: null } },
            },
            ...turn,
          );
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `manual-resume-${mode}`,
            entries: [
              ...preamble.map((entry) =>
                mode === "native" &&
                entry.type === "expect_outbound" &&
                Predicate.isObject(entry.frame) &&
                Predicate.isObject(entry.frame.params) &&
                entry.frame.method === "turn/start"
                  ? {
                      ...entry,
                      frame: {
                        ...entry.frame,
                        params: {
                          ...entry.frame.params,
                          input: [],
                        },
                      },
                    }
                  : entry,
              ),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const input = {
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`resume-${mode}`),
            text: "Hello",
          }),
          nativeThreadHasTurns: true,
        };
        const { message, ...resumeInput } = input;
        if (mode === "native")
          yield* harness.runtime.resumeTurn!({ ...resumeInput, messageId: message.messageId });
        else if (mode === "restart") {
          // The continuation after a server restart is a new turn, so its prompt goes out.
          yield* harness.runtime.startTurn({
            ...input,
            restartContinuationOfRunId: RunId.make("run-before-restart"),
          });
        } else yield* harness.runtime.startTurn(input);
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { codex: "accepts", reply: { result: {} } },
    { codex: "rejects", reply: { error: { code: -32601, message: "Method not found" } } },
  ] as const)(
    "a steer that changes the service tier still steers when Codex $codex the settings update",
    ({ codex, reply }) =>
      Effect.gen(function* () {
        const nativeThreadId = `steer-tier-thread-${codex}`;
        const nativeTurnId = `steer-tier-turn-${codex}`;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `steer-service-tier-${codex}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
              {
                type: "expect_outbound",
                label: "thread/settings/update",
                frame: {
                  id: 4,
                  method: "thread/settings/update",
                  params: { threadId: nativeThreadId, serviceTier: "fast" },
                },
              },
              { type: "emit_inbound", frame: { id: 4, ...reply } },
              {
                type: "expect_outbound",
                label: "turn/steer",
                frame: {
                  id: 5,
                  method: "turn/steer",
                  params: {
                    threadId: nativeThreadId,
                    expectedTurnId: nativeTurnId,
                    input: [{ type: "text", text: "Hurry up." }],
                  },
                },
              },
              { type: "emit_inbound", frame: { id: 5, result: { turnId: nativeTurnId } } },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-tier-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(turnInput);
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
          ),
        );
        const providerTurnId = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0];
        assert.isDefined(providerTurnId);
        if (providerTurnId === undefined) return;
        yield* harness.runtime.steerTurn({
          ...turnInput,
          providerTurnId,
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "serviceTier", value: "fast" }],
          },
          message: { ...turnInput.message, text: "Hurry up." },
        });
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { name: "an enabled skill", text: "then run $zebra-probe", reads: true, declined: true },
    { name: "a shell variable", text: "then check $HOME now", reads: true, declined: false },
    {
      name: "a skill only in a quoted reply",
      text: citingZebraProbe("Why was it blocked?"),
      reads: true,
      declined: false,
    },
    {
      name: "a skill in a comment on a quoted reply",
      text: citingZebraProbe("$zebra-probe again"),
      reads: true,
      declined: true,
    },
    { name: "a failed skill read", text: "then run $zebra-probe", reads: false, declined: false },
  ])("a steer that mentions $name is declined: $declined", ({ name, text, reads, declined }) =>
    Effect.gen(function* () {
      const nativeThreadId = "steer-skill-thread";
      const nativeTurnId = "steer-skill-turn";
      const cwd = "/workspace";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `steer-skill-${name}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "skills/list",
              frame: { id: 4, method: "skills/list", params: { cwds: [cwd] } },
            },
            {
              type: "emit_inbound",
              frame: {
                id: 4,
                ...(reads
                  ? {
                      result: {
                        data: [
                          {
                            cwd,
                            errors: [],
                            skills: [
                              {
                                name: "zebra-probe",
                                description: "Prints the probe code.",
                                enabled: true,
                                path: `${cwd}/.agents/skills/zebra-probe/SKILL.md`,
                                scope: "repo",
                              },
                            ],
                          },
                        ],
                      },
                    }
                  : { error: { code: -32601, message: "Method not found" } }),
              },
            },
            ...(declined
              ? []
              : ([
                  {
                    type: "expect_outbound",
                    label: "turn/steer",
                    frame: {
                      id: 5,
                      method: "turn/steer",
                      params: {
                        threadId: nativeThreadId,
                        expectedTurnId: nativeTurnId,
                        input: [{ type: "text", text }],
                      },
                    },
                  },
                  { type: "emit_inbound", frame: { id: 5, result: { turnId: nativeTurnId } } },
                ] as const)),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-skill-attempt"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0];
      assert.isDefined(providerTurnId);
      if (providerTurnId === undefined) return;
      const steered = yield* harness.runtime
        .steerTurn({ ...turnInput, providerTurnId, message: { ...turnInput.message, text } })
        .pipe(Effect.result);
      if (declined) {
        assert.equal(steered._tag, "Failure");
        if (steered._tag === "Failure")
          assert.equal(steered.failure._tag, "ProviderAdapterSteerDeclinedError");
      } else {
        assert.equal(steered._tag, "Success");
      }
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { codex: "records it", recorded: true, rejected: false, end: "completed" },
    { codex: "drops it on Stop", recorded: false, rejected: false, end: "interrupted" },
    { codex: "rejects it", recorded: false, rejected: true, end: "completed" },
  ] as const)(
    "reports a requeued steer read only once Codex records it: Codex $codex",
    (scenario) =>
      Effect.gen(function* () {
        const nativeThreadId = "steer-receipt-thread";
        const nativeTurnId = "steer-receipt-turn";
        const messageId = MessageId.make("message-steer-receipt");
        const steerItem = {
          type: "userMessage",
          id: "steer-receipt-item",
          clientId: messageId,
          content: [{ type: "text", text: "Launch completed.", text_elements: [] }],
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "steer-receipt",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
              {
                type: "expect_outbound",
                label: "turn/steer",
                frame: {
                  id: 4,
                  method: "turn/steer",
                  params: {
                    threadId: nativeThreadId,
                    clientUserMessageId: messageId,
                    expectedTurnId: nativeTurnId,
                    input: [{ type: "text", text: "Launch completed." }],
                  },
                },
              },
              // Codex can record a steer before it answers the request.
              ...(scenario.recorded
                ? (["item/started", "item/completed"] as const).map((method) => ({
                    type: "emit_inbound" as const,
                    label: method,
                    frame: {
                      method,
                      params: {
                        threadId: nativeThreadId,
                        turnId: nativeTurnId,
                        item: steerItem,
                        ...(method === "item/started" ? { startedAtMs: 1 } : { completedAtMs: 1 }),
                      },
                    },
                  }))
                : []),
              {
                type: "emit_inbound",
                frame: scenario.rejected
                  ? { id: 4, error: { code: -32600, message: "no active turn to steer" } }
                  : { id: 4, result: { turnId: nativeTurnId } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: scenario.end }),
                  },
                },
              },
            ],
          }),
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-receipt-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(turnInput);
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
          ),
        );
        const providerTurnId = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0];
        assert.isDefined(providerTurnId);
        if (providerTurnId === undefined) return;
        const steered = yield* harness.runtime
          .steerTurn({
            ...turnInput,
            providerTurnId,
            requeuedIfUnread: true,
            message: { ...turnInput.message, messageId, text: "Launch completed." },
          })
          .pipe(Effect.result);
        assert.equal(steered._tag, scenario.rejected ? "Failure" : "Success");
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, scenario.end);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "steer.updated" ? [[event.messageId, event.status, event.runId]] : [],
          ),
          scenario.recorded ? [[messageId, "completed", turnInput.runId]] : [],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { codex: "drops it", version: "0.166.0", end: "interrupted", reported: ["pending"] },
    { codex: "records it", version: "0.166.0", recorded: true, end: "interrupted", reported: [] },
    { codex: "refuses it", version: "0.166.0", rejected: true, end: "interrupted", reported: [] },
    { codex: "fails its turn", version: "0.166.0", end: "failed", reported: ["pending"] },
    {
      codex: "records it, then fails",
      version: "0.166.0",
      recorded: true,
      end: "failed",
      reported: [],
    },
    { codex: "finishes its turn", version: "0.166.0", end: "completed", reported: [] },
    { codex: "is too old for receipts", version: "0.165.0", end: "interrupted", reported: [] },
  ] as ReadonlyArray<{
    codex: string;
    version: string;
    recorded?: boolean;
    rejected?: boolean;
    end: "completed" | "interrupted" | "failed";
    reported: ReadonlyArray<string>;
  }>)(
    "reports a person's steer unread before its turn ends only when dropped: $codex",
    (scenario) =>
      Effect.gen(function* () {
        const nativeThreadId = "user-steer-thread";
        const nativeTurnId = "user-steer-turn";
        const messageId = MessageId.make("message-user-steer");
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "user-steer-receipt",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt: "Work.",
                codexVersion: scenario.version,
                mcpToolRefresh: true,
              }),
              {
                type: "expect_outbound",
                label: "turn/steer",
                frame: {
                  id: 4,
                  method: "turn/steer",
                  params: {
                    threadId: nativeThreadId,
                    ...(scenario.version === "0.165.0" ? {} : { clientUserMessageId: messageId }),
                    expectedTurnId: nativeTurnId,
                    input: [{ type: "text", text: "Also this." }],
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: scenario.rejected
                  ? { id: 4, error: { code: -32600, message: "no active turn to steer" } }
                  : { id: 4, result: { turnId: nativeTurnId } },
              },
              ...(scenario.recorded
                ? [
                    {
                      type: "emit_inbound" as const,
                      frame: {
                        method: "item/completed",
                        params: {
                          threadId: nativeThreadId,
                          turnId: nativeTurnId,
                          completedAtMs: 1,
                          item: {
                            type: "userMessage",
                            id: "user-steer-item",
                            clientId: messageId,
                            content: [{ type: "text", text: "Also this.", text_elements: [] }],
                          },
                        },
                      },
                    },
                  ]
                : []),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: scenario.end }),
                  },
                },
              },
            ],
          }),
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("user-steer-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(turnInput);
        const isRunning = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId;
        yield* harness.until(() => harness.events.some(isRunning));
        const running = harness.events.find(isRunning);
        if (running?.type !== "provider_turn.updated") return assert.fail("turn did not start");
        yield* harness.runtime
          .steerTurn({
            ...turnInput,
            providerTurnId: running.providerTurn.id,
            message: { ...turnInput.message, messageId, text: "Also this." },
          })
          .pipe(Effect.result);
        yield* harness.firstTerminal;
        const outcome = harness.events.flatMap((event) =>
          event.type === "steer.updated"
            ? [event.status]
            : event.type === "provider_turn.updated" && event.providerTurn.status !== "running"
              ? ["turn ended"]
              : [],
        );
        assert.deepEqual(outcome, [...scenario.reported, "turn ended"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("a recorded restart prompt confirms the steers it carries, once", () =>
    Effect.gen(function* () {
      const nativeThreadId = "restart-prompt-thread";
      const nativeTurnId = "restart-prompt-turn";
      const attemptId = RunAttemptId.make("restart-prompt-attempt");
      const promptId = MessageId.make(`message-${attemptId}`);
      const recorded = (clientId: string) => ({
        type: "emit_inbound" as const,
        frame: {
          method: "item/completed",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            completedAtMs: 1,
            item: {
              type: "userMessage",
              id: `item-${clientId}`,
              clientId,
              content: [{ type: "text", text: "one", text_elements: [] }],
            },
          },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "restart-prompt-receipt",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "one\n\ntwo\n\nreplacement",
              codexVersion: "0.166.0",
              mcpToolRefresh: true,
              clientUserMessageId: promptId,
            }),
            recorded("another-message"),
            recorded(promptId),
            recorded(promptId),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "one\n\ntwo\n\nreplacement",
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        message: {
          ...turnInput.message,
          carriedSteerMessageIds: [MessageId.make("one"), MessageId.make("two")],
        },
      });
      yield* harness.firstTerminal;
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "steer.updated" ? [[event.messageId, event.status, event.runId]] : [],
        ),
        [
          ["one", "completed", turnInput.runId],
          ["two", "completed", turnInput.runId],
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #38541 an MCP app note that changes mid-turn reaches the next steer, once.
  it.effect("steers carry MCP app notes Codex has not been sent", () =>
    Effect.gen(function* () {
      const nativeThreadId = "steer-app-context-thread";
      const nativeTurnId = "steer-app-context-turn";
      const note = "<external_mcp_app_item-1>Pressed: blue</external_mcp_app_item-1>";
      const steerFrame = (id: number, input: ReadonlyArray<string>) =>
        [
          {
            type: "expect_outbound",
            label: "turn/steer",
            frame: {
              id,
              method: "turn/steer",
              params: {
                threadId: nativeThreadId,
                expectedTurnId: nativeTurnId,
                input: input.map((text) => ({ type: "text", text })),
              },
            },
          },
          { type: "emit_inbound", frame: { id, result: { turnId: nativeTurnId } } },
        ] as const;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "steer-app-context",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            ...steerFrame(4, [note, "What did the app report?"]),
            ...steerFrame(5, ["And now?"]),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-app-context-attempt"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0];
      assert.isDefined(providerTurnId);
      if (providerTurnId === undefined) return;
      const appContext = [{ key: "mcp_app_item-1", text: "Pressed: blue" }];
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        appContext,
        message: { ...turnInput.message, text: "What did the app report?" },
      });
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        appContext,
        message: { ...turnInput.message, text: "And now?" },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("a speed change with no message updates Codex's next-turn settings", () =>
    Effect.gen(function* () {
      const nativeThreadId = "picker-tier-thread";
      const nativeTurnId = "picker-tier-turn";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "picker-service-tier",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "thread/settings/update",
              frame: {
                id: 4,
                method: "thread/settings/update",
                params: { threadId: nativeThreadId, serviceTier: "default" },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("picker-tier-attempt"),
          text: "Work.",
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      assert.isDefined(harness.runtime.applyModelSelection);
      yield* (
        harness.runtime.applyModelSelection?.({
          providerThread: harness.providerThread,
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "serviceTier", value: "default" }],
          },
        }) ?? Effect.void
      );
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("keeps native image views available to the clients", () =>
    Effect.gen(function* () {
      const nativeThreadId = "image-view-thread";
      const nativeTurnId = "image-view-turn";
      const imagePath = "file:///workspace/reference.png";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "image-view",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Show the reference." }),
            ...(["started", "completed"] as const).map((phase) => ({
              type: "emit_inbound" as const,
              label: `image ${phase}`,
              frame: {
                method: `item/${phase}`,
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "imageView", id: "image-view", path: imagePath },
                  ...(phase === "started" ? { startedAtMs: 1 } : { completedAtMs: 2 }),
                },
              },
            })),
            {
              type: "emit_inbound",
              label: "turn completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("image-view-attempt"),
          text: "Show the reference.",
        }),
      );
      yield* harness.firstTerminal;
      const images = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(images, 1);
      assert.equal(images[0]?.viewedImagePath, imagePath);
      assert.equal(images[0]?.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("stops a partial proposed plan when its turn is interrupted", () =>
    Effect.gen(function* () {
      const nativeThreadId = "partial-plan-thread";
      const nativeTurnId = "partial-plan-turn";
      const prompt = "Plan the change.";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "partial-plan-interrupted",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt,
              interactionMode: "plan",
            }),
            {
              type: "emit_inbound",
              label: "plan started",
              frame: {
                method: "item/started",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "plan", id: "probe-plan", text: "" },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "plan delta",
              frame: {
                method: "item/plan/delta",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  itemId: "probe-plan",
                  delta: "Partial plan",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("partial-plan-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: { ...turnInput.runtimePolicy, interactionMode: "plan" },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      const planItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan"
          ? [event.turnItem]
          : [],
      );
      const planNodes = harness.events.flatMap((event) =>
        event.type === "node.updated" && event.node.kind === "plan" ? [event.node] : [],
      );
      const lastItem = planItems.at(-1);
      const lastNode = planNodes.at(-1);
      assert.deepInclude(lastItem, {
        markdown: "Partial plan",
        status: "interrupted",
        streaming: false,
      });
      assert.isNotNull(lastItem?.completedAt);
      assert.equal(lastNode?.status, "interrupted");
      assert.isNotNull(lastNode?.completedAt);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "rejects a previous run's native turn when it completes %s the new start response",
    (completionOrder) =>
      Effect.gen(function* () {
        const nativeThreadId = "reused-turn-thread";
        const nativeTurnId = "reused-turn";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        const retry = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "retry-turn",
          prompt: "work",
        });
        const completion: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          label: "original turn completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `reused-turn-${completionOrder}`,
            entries: [
              ...preamble,
              withReplayRequestId(preamble[5]!, 4),
              ...(completionOrder === "before" ? [completion] : []),
              withReplayRequestId(preamble[6]!, 4),
              ...(completionOrder === "after" ? [completion] : []),
              ...retry.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
              {
                type: "emit_inbound",
                label: "retry completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "retry-turn", status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const first = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("original"),
          text: "work",
        });
        yield* harness.runtime.startTurn(first);
        const result = yield* harness.runtime
          .startTurn({
            ...first,
            runId: RunId.make("replacement"),
            attemptId: RunAttemptId.make("replacement"),
            rootNodeId: NodeId.make("replacement"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure", "a different run must not adopt the original turn");
        if (result._tag !== "Failure") return;
        const failure = result.failure;
        assert.equal(failure._tag, "ProviderAdapterTurnStartError");
        assert.instanceOf(failure.cause, ProviderAdapter.ProviderAdapterProtocolError);
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.runOrdinal),
          [1],
        );
        yield* harness.runtime.startTurn({
          ...first,
          runId: RunId.make("retry"),
          attemptId: RunAttemptId.make("retry"),
          rootNodeId: NodeId.make("retry"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
        });
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.runOrdinal, event.status]),
          [
            [1, "completed"],
            [3, "completed"],
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each(["supported", "unsupported", "invalid"] as const)(
    "delivers native history with %s app-server protocol",
    (response) =>
      Effect.gen(function* () {
        const nativeThreadId = `inject-${response}`;
        const prompt = "Only the current request";
        const history: ProviderAdapter.ProviderAdapterV2HistoricalContext = {
          context: "Historical conversation",
          messages: (["user", "assistant"] as const).map((role) => ({
            role,
            text:
              role === "user"
                ? "Original request\n" + "界".repeat(300)
                : "Partial interrupted work",
            threadId: ThreadId.make("source"),
            runId: RunId.make("source-run"),
            itemId: TurnItemId.make(`source-${role}`),
            providerThreadId: null,
            kind: `${role}_message`,
            status: "interrupted",
          })),
        };
        const items = historyResponseItems(history.messages, history.context);
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "current-turn",
          prompt,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `inject-${response}`,
          entries: [
            ...preamble.slice(0, -3),
            {
              type: "expect_outbound",
              label: "inject",
              frame: {
                id: 3,
                method: "thread/inject_items",
                params: { threadId: nativeThreadId, items },
              },
            },
            {
              type: "emit_inbound",
              label: "inject-result",
              frame:
                response === "supported"
                  ? { id: 3, result: {} }
                  : {
                      id: 3,
                      error: {
                        code: response === "unsupported" ? -32601 : -32602,
                        message: "Injection rejected",
                      },
                    },
            },
            ...(response === "invalid"
              ? []
              : preamble
                  .slice(-3)
                  .map((entry) =>
                    "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
                      ? { ...entry, frame: { ...entry.frame, id: 4 } }
                      : entry,
                  )),
          ],
        });
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        const injection = yield* harness.runtime.injectHistory!({
          providerThread: harness.providerThread,
          ...history,
        }).pipe(Effect.result);
        if (response === "invalid") {
          assert.equal(injection._tag, "Failure");
          if (injection._tag === "Failure") {
            assert.equal(injection.failure._tag, "ProviderAdapterProtocolError");
            assert.propertyVal(injection.failure.cause, "code", -32602);
            assert.notProperty(injection.failure, "payload");
          }
          assert.notInclude(requests, "turn/start");
          return;
        }
        assert.equal(injection._tag, "Success");
        if (injection._tag === "Success") assert.equal(injection.success, response === "supported");
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("inject-attempt"),
            text: prompt,
          }),
        );
        assert.equal(requests.filter((method) => method === "turn/start").length, 1);
        assert.isBelow(requests.indexOf("thread/inject_items"), requests.indexOf("turn/start"));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("adds the session MCP server and gives stdio servers the thread id", () =>
    Effect.gen(function* () {
      const scenario = "launch-mcp-servers";
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-mcp"),
        threadId: ThreadId.make(`thread-${scenario}`),
        providerSessionId: `provider-session-${scenario}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
        tools: {
          servers: [],
          disabledSkills: [],
          disabledAgentMcpServers: ["absent", "dotted.name", "remote"],
        },
      });
      const requests: Array<unknown> = [];
      const preamble = codexReplayPreamble({
        nativeThreadId: "launch-mcp-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      });
      yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble.slice(0, 3),
            {
              type: "expect_outbound",
              label: "config/read",
              frame: { id: 2, method: "config/read", params: { includeLayers: false } },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: {
                id: 2,
                result: {
                  config: {
                    mcp_servers: {
                      envprobe: { command: "python3", env: { FOO: "bar" } },
                      remote: { url: "https://example.com/mcp" },
                      "dotted.name": { command: "node" },
                    },
                  },
                  origins: {},
                },
              },
            },
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start") requests.push(params);
          }),
      );
      assert.deepEqual(requests, [
        {
          cwd: "/workspace",
          model: "gpt-5.4",
          threadSource: "user",
          config: {
            "tools.update_plan.enabled": true,
            mcp_optional_startup_grace_ms: 10_000,
            "features.concurrent_reasoning_summaries": true,
            "shell_environment_policy.set.T3CODE_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.envprobe.env.T3CODE_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.envprobe.env.T3CODE_MCP_SERVER": "1",
            "mcp_servers.t3-code": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
              disabled_tools: ["t3_thread_wait", "delegate_task"],
            },
            "mcp_servers.t3-code-direct": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: {
                Authorization: "Bearer secret-codex-token",
                "t3-direct-tools": "1",
              },
              enabled_tools: ["t3_thread_wait", "delegate_task"],
              omit_tools_from: ["code_mode", "deferred"],
            },
            // Only one the config defines: Codex refuses a thread with half a definition.
            "mcp_servers.remote.enabled": false,
          },
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("a browser MCP server gets a start limit of its own instead of the thread id", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const openThread = Effect.fnUntraced(function* (scenario: string) {
        const devtools = {
          type: "stdio" as const,
          command: "C:\\Program Files\\nodejs\\npx.cmd",
          args: ["chrome-devtools-mcp@latest"],
          env: [],
        };
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-codex-mcp"),
          threadId: ThreadId.make(`thread-${scenario}`),
          providerSessionId: `provider-session-${scenario}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-codex-token",
          browserToolsAvailable: true,
          tools: {
            ...McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            servers: [
              { name: "devtools", transport: devtools },
              // Codex already has both names, with a command and with a URL.
              {
                name: "gateway",
                transport: { type: "http", url: "https://example.com/mcp", headers: [] },
              },
              { name: "hosted", transport: devtools },
              {
                name: "shared",
                transport: { type: "http", url: "https://example.com/mcp", headers: [] },
              },
            ],
          },
        });
        let config: Record<string, unknown> = {};
        const preamble = codexReplayPreamble({
          nativeThreadId: `native-${scenario}`,
          nativeTurnId: "unused",
          prompt: "unused",
        });
        yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...preamble.slice(0, 3),
              {
                type: "expect_outbound",
                label: "config/read",
                frame: { id: 2, method: "config/read", params: { includeLayers: false } },
              },
              {
                type: "emit_inbound",
                label: "config/read",
                frame: {
                  id: 2,
                  result: {
                    config: {
                      mcp_servers: {
                        playwright: {
                          command: "npx",
                          args: ["-y", "@playwright/mcp@latest"],
                          startup_timeout_sec: 60,
                        },
                        gateway: {
                          command: "node",
                          args: ["./gateway.mjs", "--package", "@playwright/mcp@latest"],
                        },
                        wrapped: { command: "npx", args: ["-p", "@playwright/mcp", "gateway"] },
                        hosted: { url: "https://example.com/hosted" },
                        shared: { url: "https://example.com/shared" },
                      },
                    },
                    origins: {},
                  },
                },
              },
              ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
            ],
          }),
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              if (method === "thread/start")
                config = (params as { readonly config: Record<string, unknown> }).config;
            }),
        );
        return config;
      });

      const config = yield* openThread("browser-mcp-first");
      // A gateway that only gets a browser server's package as an argument is another server.
      for (const name of ["gateway", "wrapped"])
        assert.equal(
          config[`mcp_servers.${name}.env.T3CODE_THREAD_ID`],
          "thread-browser-mcp-first",
        );
      // Codex merges entries of one name and refuses a command with a URL, so its own one stays.
      assert.notProperty(config, "mcp_servers.gateway");
      assert.notProperty(config, "mcp_servers.hosted");
      assert.deepEqual(config["mcp_servers.shared"], {
        url: "https://example.com/mcp",
        http_headers: {},
      });
      // Codex finds a server's saved tools by its env, so a browser server's is the same in every
      // thread. The start limit is what differs, or Codex could share the browser.
      assert.notProperty(config, "mcp_servers.playwright.env.T3CODE_THREAD_ID");
      const limit = Number(config["mcp_servers.playwright.startup_timeout_sec"]);
      assert.isTrue(limit > 60 && limit < 61);
      const devtools = config["mcp_servers.devtools"] as {
        readonly env: unknown;
        readonly startup_timeout_sec: number;
      };
      assert.deepEqual(devtools.env, { T3CODE_MCP_SERVER: "1" });
      assert.isTrue(devtools.startup_timeout_sec > 30 && devtools.startup_timeout_sec < 31);
      const second = yield* openThread("browser-mcp-second");
      assert.notEqual(Number(second["mcp_servers.playwright.startup_timeout_sec"]), limit);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  /** A Codex that keeps a loaded thread's config until it unloads, like the real one. */
  const openCodexWithLoadedConfig = (options: {
    readonly scenario: string;
    readonly config: Record<string, unknown> | null;
    readonly version?: string;
    readonly backgroundCompaction?: Effect.Effect<boolean>;
  }) =>
    Effect.gen(function* () {
      const { scenario } = options;
      const nativeThreadId = `native-${scenario}`;
      const threadId = ThreadId.make(`thread-${scenario}`);
      const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const emit = (frame: unknown) =>
        Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));

      let config: Record<string, unknown> | null = options.config;
      let loaded = false;
      let loadedConfig: Record<string, unknown> = {};
      let turnSeq = 0;
      let leaveCommandRunning = false;
      let commandTurnId: string | null = null;
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const threadPayload =
        preamble[4]?.type === "emit_inbound" &&
        Predicate.isObject(preamble[4].frame) &&
        Predicate.isObject(preamble[4].frame["result"])
          ? preamble[4].frame["result"]
          : {};
      const commandFrame = (method: "item/started" | "item/completed") => ({
        method,
        params: {
          item: backgroundCommandItem(method === "item/started" ? "inProgress" : "completed"),
          threadId: nativeThreadId,
          turnId: commandTurnId,
          ...(method === "item/started"
            ? { startedAtMs: 1782622441500 }
            : { completedAtMs: 1782622465500 }),
        },
      });
      const loadConfig = (params: Record<string, unknown>) => {
        loaded = true;
        loadedConfig = Predicate.isObject(params["config"]) ? { ...params["config"] } : {};
      };

      const client = yield* CodexClient.make(
        Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.fromQueue(input),
          stdout: () =>
            Sink.forEach((chunk: string | Uint8Array) =>
              Effect.gen(function* () {
                const frame = JSON.parse(
                  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                ) as {
                  readonly id?: number;
                  readonly method: string;
                  readonly params?: Record<string, unknown>;
                };
                if (frame.id === undefined) return;
                const params = frame.params ?? {};
                switch (frame.method) {
                  case "initialize":
                    return yield* emit({
                      id: frame.id,
                      result: {
                        userAgent: `T3 Code/${options.version ?? "0.172.0"}`,
                        codexHome: "/tmp/codex-home",
                        platformFamily: "unix",
                        platformOs: "linux",
                      },
                    });
                  case "config/read":
                    return yield* emit(
                      config === null
                        ? { id: frame.id, error: { code: -32001, message: "Server overloaded" } }
                        : { id: frame.id, result: { config, origins: {} } },
                    );
                  case "thread/start":
                    loadConfig(params);
                    return yield* emit({ id: frame.id, result: threadPayload });
                  case "thread/unsubscribe":
                    loaded = false;
                    loadedConfig = {};
                    return yield* emit({ id: frame.id, result: { status: "unsubscribed" } });
                  case "thread/resume":
                    // Codex keeps a loaded thread's config overrides on an in-place resume.
                    if (!loaded) loadConfig(params);
                    return yield* emit({
                      id: frame.id,
                      result: { thread: { id: nativeThreadId, updatedAt: 1782622441 } },
                    });
                  case "turn/start": {
                    // Codex rejects an env override for a server the config no longer defines.
                    const orphan = Object.keys(loadedConfig).some((key) => {
                      const name = /^mcp_servers\.([^.]+)\.env\./.exec(key)?.[1];
                      return (
                        name !== undefined && !Object.hasOwn(config?.["mcp_servers"] ?? {}, name)
                      );
                    });
                    if (orphan) {
                      return yield* emit({
                        id: frame.id,
                        error: {
                          code: -32603,
                          message: "failed to load workspace requirements: invalid data",
                        },
                      });
                    }
                    turnSeq += 1;
                    const turnId = `turn-${turnSeq}`;
                    yield* emit({
                      id: frame.id,
                      result: { turn: makeCodexReplayTurn({ id: turnId, status: "inProgress" }) },
                    });
                    if (leaveCommandRunning) {
                      leaveCommandRunning = false;
                      commandTurnId = turnId;
                      yield* emit(commandFrame("item/started"));
                    }
                    return yield* emit({
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
                      },
                    });
                  }
                  case "thread/backgroundTerminals/list":
                    return yield* emit({
                      id: frame.id,
                      result: {
                        data: commandTurnId === null ? [] : [{ processId: "4242" }],
                        nextCursor: null,
                      },
                    });
                  default:
                    return yield* emit({ id: frame.id, result: {} });
                }
              }),
            ),
          stderr: () => Sink.drain,
        }),
        {},
        Effect.never,
      );

      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
          Effect.orDie,
        ),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`session-${scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        ...(options.backgroundCompaction === undefined
          ? {}
          : { backgroundCompaction: options.backgroundCompaction }),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const turn = (attempt: string) =>
        Effect.gen(function* () {
          return yield* runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(attempt),
              text: attempt,
            }),
            modelSelection: {
              ...CODEX_TEST_MODEL_SELECTION,
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          });
        });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const awaitEvent = (matches: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Queue.take(events).pipe(Effect.repeat({ until: matches }), Effect.asVoid);
      return {
        turn,
        turnLeavingCommand: Effect.fnUntraced(function* (attempt: string) {
          leaveCommandRunning = true;
          yield* turn(attempt);
          yield* awaitEvent((event) => event.type === "turn.terminal");
        }),
        finishCommand: Effect.gen(function* () {
          const frame = commandFrame("item/completed");
          commandTurnId = null;
          yield* emit(frame);
          yield* awaitEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.status === "completed",
          );
        }),
        threadId,
        turnCount: () => turnSeq,
        loadedConfig: () => loadedConfig,
        setConfig: (next: Record<string, unknown>) => {
          config = next;
        },
      };
    });
  const layerLoadedConfig = Layer.mergeAll(
    IdAllocator.layer,
    layerAdapterServices,
    NodeServices.layer,
    NodeCrypto.layer,
  );

  // regression: #40756 removing a stdio MCP server from a loaded chat must not break its next turn
  it.effect("keeps a loaded thread usable after a stdio MCP server is removed", () =>
    Effect.gen(function* () {
      const codex = yield* openCodexWithLoadedConfig({
        scenario: "removed-stdio-mcp",
        config: { mcp_servers: { alpha: { command: "python3" }, beta: { command: "node" } } },
      });
      yield* codex.turn("attempt-1");
      codex.setConfig({ mcp_servers: { alpha: { command: "python3" } } });
      yield* codex.turn("attempt-2");

      assert.equal(codex.turnCount(), 2);
      const loadedConfig = codex.loadedConfig();
      assert.equal(loadedConfig["mcp_servers.alpha.env.T3CODE_THREAD_ID"], codex.threadId);
      assert.equal(loadedConfig["mcp_servers.alpha.env.T3CODE_MCP_SERVER"], "1");
      assert.equal(loadedConfig["model_reasoning_effort"], "high");
    }).pipe(Effect.scoped, Effect.provide(layerLoadedConfig)),
  );

  it.effect.each([
    { version: "0.164.0", refreshes: true },
    // Codex before 0.164.0 does not know this feature and can refuse the thread over it.
    { version: "0.164.0-alpha.1", refreshes: false },
    { version: "0.163.0", refreshes: false },
  ])("asks Codex $version to refresh MCP tools: $refreshes", ({ version, refreshes }) =>
    Effect.gen(function* () {
      const codex = yield* openCodexWithLoadedConfig({
        scenario: `mcp-tool-list-changed-${version}`,
        config: {},
        version,
      });
      assert.equal(
        codex.loadedConfig()["features.mcp_tool_list_changed"],
        refreshes ? true : undefined,
      );
    }).pipe(Effect.scoped, Effect.provide(layerLoadedConfig)),
  );

  it.effect("applies the background compaction switch to a loaded thread at its next turn", () =>
    Effect.gen(function* () {
      const enabled = yield* Ref.make(false);
      const codex = yield* openCodexWithLoadedConfig({
        scenario: "background-compaction-switch",
        config: { mcp_servers: { alpha: { command: "python3" } } },
        backgroundCompaction: Ref.get(enabled),
      });
      yield* codex.turn("attempt-1");
      assert.notProperty(codex.loadedConfig(), "features.async_compaction");

      yield* Ref.set(enabled, true);
      yield* codex.turn("attempt-2");
      assert.deepEqual(codex.loadedConfig()["features.async_compaction"], {
        enabled: true,
        model_async_compact_threshold_percent: 85,
      });
      assert.equal(codex.loadedConfig()["mcp_servers.alpha.env.T3CODE_THREAD_ID"], codex.threadId);

      yield* Ref.set(enabled, false);
      yield* codex.turn("attempt-3");
      assert.notProperty(codex.loadedConfig(), "features.async_compaction");
      assert.equal(codex.turnCount(), 3);
    }).pipe(Effect.scoped, Effect.provide(layerLoadedConfig)),
  );

  it.effect(
    "keeps a background command running when the background compaction switch changes",
    () =>
      Effect.gen(function* () {
        const enabled = yield* Ref.make(false);
        const codex = yield* openCodexWithLoadedConfig({
          scenario: "background-compaction-switch-with-command",
          config: {},
          backgroundCompaction: Ref.get(enabled),
        });
        yield* codex.turnLeavingCommand("attempt-1");
        yield* Ref.set(enabled, true);
        // A reload would unload the thread, and Codex ends its commands with it.
        yield* codex.turn("attempt-2");
        assert.notProperty(codex.loadedConfig(), "features.async_compaction");

        yield* codex.finishCommand;
        yield* codex.turn("attempt-3");
        assert.property(codex.loadedConfig(), "features.async_compaction");
      }).pipe(Effect.scoped, Effect.provide(layerLoadedConfig)),
  );

  it.effect.each([
    { name: "an older Codex", version: "0.163.0-alpha.1", config: {} },
    { name: "a custom compact limit", config: { model_auto_compact_token_limit: 200_000 } },
    { name: "a config that could not be read", config: null },
  ])("starts background compaction at Codex's own threshold with $name", ({ name, ...options }) =>
    Effect.gen(function* () {
      const codex = yield* openCodexWithLoadedConfig({
        scenario: `background-compaction-plain-${name.replaceAll(" ", "-")}`,
        backgroundCompaction: Effect.succeed(true),
        ...options,
      });
      assert.equal(codex.loadedConfig()["features.async_compaction"], true);
      assert.equal(codex.loadedConfig()["suppress_unstable_features_warning"], true);
    }).pipe(Effect.scoped, Effect.provide(layerLoadedConfig)),
  );

  it.effect("sets the thread source for user threads and delegate_task children", () =>
    Effect.gen(function* () {
      const scenario = "delegated-thread-source";
      const preamble = codexReplayPreamble({
        nativeThreadId: "delegated-parent-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      }).slice(0, 5);
      const childStart = codexReplayPreamble({
        nativeThreadId: "delegated-child-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      })
        .slice(3, 5)
        .map((entry) => withReplayRequestId(entry, 3))
        .map((entry) =>
          entry.type === "expect_outbound" &&
          Predicate.isObject(entry.frame) &&
          Predicate.isObject(entry.frame["params"])
            ? {
                ...entry,
                frame: {
                  ...entry.frame,
                  params: { ...entry.frame["params"], threadSource: "subagent" },
                },
              }
            : entry,
        );
      const threadSources: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario, entries: [...preamble, ...childStart] }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start" && Predicate.isObject(params)) {
              threadSources.push(params["threadSource"]);
            }
          }),
      );
      const childThreadId = (yield* IdAllocator.IdAllocatorV2).derive.delegatedTaskThread({
        commandId: CommandId.make(`mcp:${scenario}:delegate-task:child`),
      });
      yield* harness.runtime.ensureThread({
        threadId: childThreadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      assert.deepEqual(threadSources, ["user", "subagent"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("adds the user's MCP servers and skill switches as their own config keys", () =>
    Effect.gen(function* () {
      const scenario = "user-mcp-servers";
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-user-tools"),
        threadId: ThreadId.make(`thread-${scenario}`),
        providerSessionId: `provider-session-${scenario}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
        tools: {
          servers: [
            {
              name: "files",
              transport: { type: "stdio", command: "node", args: [], env: [] },
            },
            {
              name: "linear",
              transport: {
                type: "http",
                url: "https://mcp.linear.app/mcp",
                headers: [{ name: "Authorization", value: "Bearer lin", sensitive: true }],
                oauth: { clientId: "client-id", clientSecret: { value: "kept", sensitive: true } },
              },
            },
          ],
          disabledSkills: ["grill-me"],
        },
      });
      const requests: Array<{ readonly config: Record<string, unknown> }> = [];
      yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          // The thread's skill switches are owned config, which replay checks.
          entries: codexReplayPreamble({
            nativeThreadId: "user-mcp-thread",
            nativeTurnId: "unused",
            prompt: "unused",
          })
            .slice(0, 5)
            .map((entry) =>
              entry.type === "expect_outbound" && entry.label === "thread/start"
                ? {
                    ...entry,
                    frame: {
                      id: 2,
                      method: "thread/start",
                      params: {
                        config: {
                          ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                          skills: { config: [{ name: "grill-me", enabled: false }] },
                        },
                      },
                    },
                  }
                : entry,
            ),
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start") {
              requests.push(params as { readonly config: Record<string, unknown> });
            }
          }),
      );
      const config = requests[0]?.config ?? {};
      // One key per server, so launch-argument servers survive like with t3-code.
      assert.deepEqual(config["mcp_servers.files"], {
        command: "node",
        args: [],
        env: { T3CODE_THREAD_ID: `thread-${scenario}`, T3CODE_MCP_SERVER: "1" },
      });
      // The agent signs in as before; the client from settings stays in T3 Code.
      assert.deepEqual(config["mcp_servers.linear"], {
        url: "https://mcp.linear.app/mcp",
        http_headers: { Authorization: "Bearer lin" },
      });
      assert.isUndefined(config.mcp_servers);
      assert.deepEqual(config.skills, { config: [{ name: "grill-me", enabled: false }] });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #15839 launch-arg MCP servers survive the thread's t3-code server
  it.effect("replays historical and dotted MCP config while enforcing other thread config", () =>
    Effect.gen(function* () {
      const recordedServer = {
        url: "http://127.0.0.1:41000/mcp",
        http_headers: { Authorization: "Bearer recorded-token" },
      };
      const currentConfig = {
        "tools.update_plan.enabled": true,
        "mcp_servers.t3-code": {
          url: "http://127.0.0.1:42000/mcp",
          http_headers: { Authorization: "Bearer current-token" },
        },
        "mcp_servers.extra.command": "cat",
      };
      for (const recordedMcp of [
        { mcp_servers: { "t3-code": recordedServer } },
        { "mcp_servers.t3-code": recordedServer, "mcp_servers.extra.command": "echo" },
      ]) {
        const entries = codexReplayPreamble({
          nativeThreadId: "replayed-mcp-thread",
          nativeTurnId: "unused",
          prompt: "unused",
        })
          .slice(3, 5)
          .map((entry) => withReplayRequestId(entry, 1));
        entries[0] = {
          type: "expect_outbound",
          frame: {
            id: 1,
            method: "thread/start",
            params: { config: { "tools.update_plan.enabled": true, ...recordedMcp } },
          },
        };
        entries.push({
          ...entries[0],
          frame: {
            id: 2,
            method: "thread/start",
            params: { config: { "tools.update_plan.enabled": true, ...recordedMcp } },
          },
        });
        const driver = yield* CodexReplay.makeReplayDriver(
          makeCodexReplayTranscript({
            scenario: "mcp-config-normalization",
            entries,
          }),
        );
        yield* Effect.gen(function* () {
          const client = yield* CodexClient.CodexAppServerClient;
          const response = yield* client.request("thread/start", { config: currentConfig });
          assert.equal(response.thread.id, "replayed-mcp-thread");
          assert.isNull((yield* Ref.get(driver.state)).failure);
          yield* client
            .request("thread/start", {
              config: { ...currentConfig, "tools.update_plan.enabled": false },
            })
            .pipe(Effect.flip);
          assert.instanceOf(
            (yield* Ref.get(driver.state)).failure,
            CodexReplay.CodexAppServerReplayFrameMismatchError,
          );
        }).pipe(Effect.provide(CodexReplay.layerReplayWithDriver(driver)));
      }
    }),
  );

  it.effect("waits for native start before interrupting an acknowledged queued turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "early-stop-thread";
      const nativeTurnId = "early-stop-turn";
      const prompt = "Run a command.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const transcript = makeCodexReplayTranscript({
        scenario: "early-stop-await-native-start",
        entries: [
          ...preamble.slice(0, -2),
          {
            type: "emit_inbound",
            label: "turn/start/queued",
            frame: {
              id: 3,
              result: {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                  startedAt: null,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/started",
            afterMs: 1000,
            frame: {
              method: "turn/started",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      let interruptSent = false;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            if (method === "turn/interrupt") interruptSent = true;
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("early-stop-attempt"),
          text: prompt,
        }),
      );
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      assert.isFalse(interruptSent, "Stop must not reach Codex before native turn/started");
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(interrupt);
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("asks again when Codex is too busy to take a Stop", () =>
    Effect.gen(function* () {
      const nativeThreadId = "overloaded-stop-thread";
      const nativeTurnId = "overloaded-stop-turn";
      const prompt = "Run a command.";
      let interrupts = 0;
      const started = yield* Deferred.make<void>();
      const refused = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "overloaded-stop",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: nativeThreadId, turnId: nativeTurnId },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "provider_turn.updated"
            ? Deferred.succeed(started, undefined)
            : Effect.void,
        (method) =>
          Effect.suspend(() => {
            if (method !== "turn/interrupt") return Effect.void;
            interrupts += 1;
            if (interrupts > 1) return Effect.void;
            return Deferred.succeed(refused, undefined).pipe(
              Effect.andThen(
                new CodexError.CodexAppServerRequestError({
                  code: -32001,
                  errorMessage: "Server overloaded; retry later.",
                }),
              ),
            );
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("overloaded-stop-attempt"),
          text: prompt,
        }),
      );
      yield* Deferred.await(started);
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const stopping = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(refused);
      yield* TestClock.adjust("999 millis");
      assert.equal(interrupts, 1);
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust("1 millis");
      yield* Fiber.join(stopping);
      yield* harness.firstTerminal;
      assert.equal(interrupts, 2);
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { status: "completed", deadline: false },
    { status: "failed", deadline: false },
    { status: "completed", deadline: true },
  ] as const)(
    "cancels a refused Stop on a $status turn (deadline: $deadline)",
    ({ status, deadline }) =>
      Effect.gen(function* () {
        const nativeThreadId = "ended-before-stop-retry-thread";
        const nativeTurnId = "ended-before-stop-retry-turn";
        const prompt = "Run a command.";
        let interrupts = 0;
        const started = yield* Deferred.make<void>();
        const refused = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `ended-before-stop-retry-${status}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              {
                type: "emit_inbound",
                afterMs: deadline ? 20_000 : 500,
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "provider_turn.updated"
              ? Deferred.succeed(started, undefined)
              : Effect.void,
          (method) =>
            Effect.suspend(() => {
              if (method !== "turn/interrupt") return Effect.void;
              interrupts += 1;
              return Deferred.succeed(refused, undefined).pipe(
                Effect.andThen(
                  new CodexError.CodexAppServerRequestError({
                    code: -32001,
                    errorMessage: "Server overloaded; retry later.",
                  }),
                ),
              );
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("ended-before-stop-retry-attempt"),
            text: prompt,
          }),
        );
        yield* Deferred.await(started);
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId,
        });
        const stopping = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.timeoutOption("10 seconds"), Effect.forkScoped);
        yield* Deferred.await(refused);
        if (deadline) {
          yield* TestClock.adjust("10 seconds");
          assert.isTrue(Option.isNone(yield* Fiber.join(stopping)));
          const requestsAtDeadline = interrupts;
          assert.isAbove(requestsAtDeadline, 1);
          yield* TestClock.adjust("20 seconds");
          assert.equal(interrupts, requestsAtDeadline);
        } else {
          yield* TestClock.adjust("500 millis");
          yield* harness.firstTerminal;
          yield* TestClock.adjust("2 seconds");
          assert.equal(interrupts, 1);
          assert.isTrue(Option.isSome(yield* Fiber.join(stopping)));
        }
        yield* harness.firstTerminal;
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("keeps an accepted turn stoppable when Stop interrupts its start", () =>
    Effect.gen(function* () {
      const nativeThreadId = "cancelled-start-thread";
      const nativeTurnId = "cancelled-start-turn";
      const prompt = "Run a command.";
      const transcript = makeCodexReplayTranscript({
        scenario: "cancelled-accepted-start",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
          {
            type: "emit_inbound",
            label: "after turn/started",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: { threadId: null, name: "unused", status: "ready", error: null },
            },
          },
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      const accepted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const turnStartedHandled = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "turn/start"
            ? Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        undefined,
        undefined,
        // Notifications dispatch in order, so the next one proves turn/started was handled.
        (method) =>
          method === "mcpServer/startupStatus/updated"
            ? Deferred.succeed(turnStartedHandled, undefined).pipe(Effect.asVoid)
            : Effect.void,
      );
      const starting = yield* harness.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("cancelled-start-attempt"),
            text: prompt,
          }),
        )
        .pipe(Effect.forkScoped);
      // Stop lands after Codex accepted turn/start but before its reply reaches T3.
      yield* Deferred.await(accepted);
      yield* Fiber.interrupt(starting);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(turnStartedHandled);
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const stopped = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isSuccess(stopped), "Stop must reach the turn Codex accepted");
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["subagent", "remote", "toggled-off"] as const)(
    "never samples a suggestion for a %s thread",
    (delegation) =>
      Effect.gen(function* () {
        const nativeThreadId = `suggest-${delegation}-thread`;
        const prompt = "Continue the task.";
        const first = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: `${delegation}-turn-1`,
          prompt,
        });
        const second = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: `${delegation}-turn-2`,
          prompt,
        });
        const completed = (nativeTurnId: string): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label: `${nativeTurnId} completed`,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        });
        // The second turn is a barrier: a stray sample from the first turn is sent before it ends.
        const requests: Array<string> = [];
        const enabled = yield* Ref.make(true);
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `prompt-suggestion-${delegation}`,
            entries: [
              ...first,
              completed(`${delegation}-turn-1`),
              ...second.slice(5, 7).map((entry) => withReplayRequestId(entry, 4)),
              completed(`${delegation}-turn-2`),
            ],
          }),
          undefined,
          (method) => Effect.sync(() => requests.push(method)),
          undefined,
          undefined,
          undefined,
          Ref.get(enabled),
        );
        // The flag is read per turn: turning it off after the session opened stops sampling.
        if (delegation === "toggled-off") yield* Ref.set(enabled, false);
        const base = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`${delegation}-attempt-1`),
          text: prompt,
        });
        const parentThreadId = ThreadId.make("thread-codex-suggestion-parent");
        const turn = {
          ...base,
          appThread:
            delegation === "toggled-off"
              ? base.appThread
              : delegation === "subagent"
                ? {
                    ...base.appThread,
                    lineage: {
                      parentThreadId,
                      relationshipToParent: "subagent" as const,
                      rootThreadId: parentThreadId,
                    },
                  }
                : {
                    ...base.appThread,
                    delegatedFrom: {
                      environmentId: EnvironmentId.make("environment-codex-suggestion-parent"),
                      threadId: parentThreadId,
                      title: "Parent",
                    },
                  },
        };
        yield* harness.runtime.startTurn(turn);
        yield* harness.awaitTerminal(1);
        yield* harness.runtime.startTurn({
          ...turn,
          runId: RunId.make(`${delegation}-run-2`),
          attemptId: RunAttemptId.make(`${delegation}-attempt-2`),
          rootNodeId: NodeId.make(`${delegation}-root-2`),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
        });
        yield* harness.awaitTerminal(2);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed", "completed"],
        );
        assert.notInclude(requests, "thread/sample");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("does not suggest a sample that imitates a delegated task wake", () =>
    Effect.gen(function* () {
      const nativeThreadId = "suggest-wake-thread";
      const prompt = "Delegate the README check.";
      const first = codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn-1", prompt });
      const second = codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn-2", prompt });
      const completedAndSampled = (
        nativeTurnId: string,
        id: number,
        text: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "emit_inbound",
          label: `${nativeTurnId} completed`,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        },
        {
          type: "expect_outbound",
          label: `${nativeTurnId} thread/sample`,
          frame: {
            id,
            method: "thread/sample",
            params: {
              threadId: nativeThreadId,
              expectedTurnId: nativeTurnId,
              prompt: CodexAdapterV2.CODEX_PROMPT_SUGGESTION_PROMPT,
              effort: "low",
            },
          },
        },
        {
          type: "emit_inbound",
          label: `${nativeTurnId} thread/sample`,
          frame: { id, result: { sourceTurnId: nativeTurnId, text } },
        },
      ];
      // The second turn's ordinary suggestion is the barrier for the first turn's sample.
      const firstSampleAnswered = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "prompt-suggestion-delegated-wake",
          entries: [
            ...first,
            ...completedAndSampled(
              "wake-turn-1",
              4,
              "Delegated task (Read README) [completed]: Here is the first line of the README.",
            ),
            ...second.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
            ...completedAndSampled("wake-turn-2", 6, "add tests for subtract"),
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "wake-turn-1 thread/sample"
            ? Deferred.succeed(firstSampleAnswered, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        Effect.succeed(true),
      );
      const turn = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("wake-attempt-1"),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turn);
      yield* harness.awaitTerminal(1);
      yield* Deferred.await(firstSampleAnswered);
      yield* harness.runtime.startTurn({
        ...turn,
        runId: RunId.make("wake-run-2"),
        attemptId: RunAttemptId.make("wake-attempt-2"),
        rootNodeId: NodeId.make("wake-root-2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
      });
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "prompt_suggestion.updated" && event.text === "add tests for subtract",
        ),
      );
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "prompt_suggestion.updated" ? [event.text] : [],
        ),
        ["add tests for subtract"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("still suggests a next prompt when a delegated task finishes mid-turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "suggest-notice-thread";
      const nativeTurnId = "suggest-notice-turn";
      const notice = "Delegated task finished.";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "prompt-suggestion-delegated-notice",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId: nativeThreadId,
                  expectedTurnId: nativeTurnId,
                  input: [{ type: "text", text: notice }],
                },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: { turnId: nativeTurnId } } },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/sample",
              frame: {
                id: 5,
                method: "thread/sample",
                params: {
                  threadId: nativeThreadId,
                  expectedTurnId: nativeTurnId,
                  prompt: CodexAdapterV2.CODEX_PROMPT_SUGGESTION_PROMPT,
                  effort: "low",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/sample",
              frame: {
                id: 5,
                result: { sourceTurnId: nativeTurnId, text: "add tests for subtract" },
              },
            },
          ],
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.succeed(true),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("suggest-notice-attempt"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
        ),
      );
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0];
      assert.isDefined(providerTurnId);
      if (providerTurnId === undefined) return;
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId,
        message: {
          ...turnInput.message,
          messageId: MessageId.make("suggest-notice-completion"),
          text: notice,
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: turnInput.runId,
            generation: 1,
            taskIds: [NodeId.make("suggest-notice-task")],
          },
        },
      });
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "prompt_suggestion.updated" && event.text === "add tests for subtract",
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("samples a next-prompt suggestion after a completed root turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "suggest-thread";
      const nativeTurnId = "suggest-turn";
      const prompt = "Add a subtract function.";
      const transcript = makeCodexReplayTranscript({
        scenario: "prompt-suggestion",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
          {
            type: "expect_outbound",
            label: "thread/sample",
            frame: {
              id: 4,
              method: "thread/sample",
              params: {
                threadId: nativeThreadId,
                expectedTurnId: nativeTurnId,
                prompt: CodexAdapterV2.CODEX_PROMPT_SUGGESTION_PROMPT,
                effort: "low",
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/sample",
            frame: {
              id: 4,
              result: {
                sourceTurnId: nativeTurnId,
                responseId: "resp-suggest",
                text: "  add tests for subtract\n",
                inputTokens: 11448,
                cachedInputTokens: 11264,
                outputTokens: 16,
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.succeed(true),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("suggest-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.until(() =>
        harness.events.some((event) => event.type === "prompt_suggestion.updated"),
      );
      assert.deepEqual(
        harness.events.filter((event) => event.type === "prompt_suggestion.updated"),
        [
          {
            type: "prompt_suggestion.updated",
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            threadId: harness.threadId,
            runId: turnInput.runId,
            text: "add tests for subtract",
          },
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const assistantMessages = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
        event.type === "message.updated" && event.message.role === "assistant",
    );

  it.effect("keeps an asynchronous Codex question actionable after the turn completes", () =>
    Effect.gen(function* () {
      const nativeThreadId = "async-question-thread";
      const nativeTurnId = "async-question-turn";
      const usage = {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      };
      const transcript = makeCodexReplayTranscript({
        scenario: "async-question-and-billed-usage",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "Continue while I decide.",
          }),
          {
            type: "emit_inbound",
            label: "question",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: {
                  type: "agentMessage",
                  id: "async-question-item",
                  text: "Which branch?",
                  delivery: "async",
                  questions: [{ title: "Which branch?", options: ["main", "dev"] }],
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "usage",
            frame: {
              method: "thread/tokenUsage/updated",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("async-question-attempt"),
          text: "Continue while I decide.",
        }),
      );
      yield* harness.firstTerminal;
      const requests = harness.events.flatMap((event) =>
        event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
      );
      assert.lengthOf(requests, 1);
      assert.equal(requests[0]?.status, "pending");
      assert.deepEqual(requests[0]?.responseCapability, { type: "message" });
      const questionItem = harness.events.find(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      assert.equal(questionItem?.type, "turn_item.updated");
      if (
        questionItem?.type === "turn_item.updated" &&
        questionItem.turnItem.type === "user_input_request"
      ) {
        assert.deepEqual(
          questionItem.turnItem.questions[0]?.options.map((option) => option.label),
          ["main", "dev"],
        );
        assert.equal(questionItem.turnItem.responseMode, "message");
      }
      const questionNode = harness.events.find(
        (event) => event.type === "node.updated" && event.node.id === requests[0]?.nodeId,
      );
      assert.equal(questionNode?.type === "node.updated" && questionNode.node.countsForRun, false);
      const contextReport = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage !== undefined,
      );
      assert.equal(contextReport?.type, "provider_turn.updated");
      if (contextReport?.type === "provider_turn.updated") {
        assert.equal(
          contextReport.providerTurn.runAttemptId,
          RunAttemptId.make("async-question-attempt"),
        );
        assert.equal(contextReport.providerTurn.providerThreadId, harness.providerThread.id);
        assert.equal(contextReport.providerTurn.tokenUsage?.usedTokens, 15);
        assert.equal(contextReport.providerTurn.tokenUsage?.maxTokens, 200_000);
      }
      const completed = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(completed?.type, "provider_turn.updated");
      if (completed?.type === "provider_turn.updated") {
        assert.deepEqual(completed.providerTurn.turnTokenUsage, {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningTokens: 1,
        });
      }
      assert.isEmpty(assistantMessages(harness.events));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("keeps an asynchronous Codex alert distinguishable from the final answer", () =>
    Effect.gen(function* () {
      const nativeThreadId = "async-alert-thread";
      const nativeTurnId = "async-alert-turn";
      const agentMessage = (id: string, text: string, delivery: "async" | null) => ({
        type: "emit_inbound" as const,
        label: id,
        frame: {
          method: "item/completed",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            item: {
              type: "agentMessage",
              id,
              text,
              phase: "final_answer",
              delivery,
              questions: null,
            },
          },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "async-alert-and-final-answer",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "Alert me, then finish.",
          }),
          agentMessage("call_alert_1", "I found an important detail.", "async"),
          agentMessage("msg_final", "Here is the ordinary final answer.", null),
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("async-alert-attempt"),
          text: "Alert me, then finish.",
        }),
      );
      yield* harness.firstTerminal;
      const classification = (nativeId: string) => {
        const item = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        assert.equal(item?.type, "turn_item.updated");
        if (item?.type !== "turn_item.updated") return {};
        const {
          id: _id,
          nodeId: _nodeId,
          messageId: _messageId,
          nativeItemRef: _nativeItemRef,
          ordinal: _ordinal,
          text: _text,
          startedAt: _startedAt,
          completedAt: _completedAt,
          updatedAt: _updatedAt,
          ...rest
        } = item.turnItem as typeof item.turnItem & { messageId?: unknown; text?: unknown };
        return rest;
      };
      assert.notDeepEqual(classification("call_alert_1"), classification("msg_final"));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("returns a Codex question's answer under its native question id", () =>
    Effect.gen(function* () {
      const nativeThreadId = "question-id-thread";
      const nativeTurnId = "question-id-turn";
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-question-native-id",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Pick one." }),
          {
            type: "emit_inbound",
            label: "question",
            frame: {
              id: 100,
              method: "item/tool/requestUserInput",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                itemId: "question-id-item",
                isBlocking: true,
                questions: [
                  {
                    id: " choice ",
                    header: "Choice",
                    question: "Which option?",
                    options: [{ label: "A", description: "Option A" }],
                  },
                ],
              },
            },
          },
          {
            type: "expect_outbound",
            label: "answer",
            frame: { id: 100, result: { answers: { " choice ": { answers: ["A"] } } } },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("question-id-attempt"),
          text: "Pick one.",
        }),
      );
      const questionItem = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? [event.turnItem]
            : [],
        )[0];
      const request = () =>
        harness.events.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
        )[0];
      yield* harness.until(() => questionItem() !== undefined && request() !== undefined);
      const publishedId = questionItem()!.questions[0]!.id;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request()!.id,
        answers: { [publishedId]: ["A"] },
      });
      yield* harness.firstTerminal;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("records the model Codex reports on the root provider turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "reported-model-thread";
      const nativeTurnId = "reported-model-turn";
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-reported-model",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
          {
            type: "emit_inbound",
            label: "rerouted",
            frame: {
              method: "model/rerouted",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                fromModel: "gpt-6-astra",
                toModel: "gpt-5.6-sol",
                reason: "highRiskCyberActivity",
              },
            },
          },
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("reported-model-attempt"),
          text: "say hi",
        }),
      );
      yield* harness.firstTerminal;
      const completed = harness.events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(completed?.type, "provider_turn.updated");
      if (completed?.type !== "provider_turn.updated") return;
      assert.deepEqual(completed.providerTurn.turnTokenUsage?.models, ["gpt-5.6-sol"]);
      assert.equal(completed.providerTurn.model, "gpt-5.6-sol");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("names the native thread after the T3 title and retries a failed rename", () =>
    Effect.gen(function* () {
      const nativeThreadId = "thread-name-thread";
      const nameSet = (
        id: number,
        name: string,
        response: "result" | "error",
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "thread/name/set",
          frame: { id, method: "thread/name/set", params: { threadId: nativeThreadId, name } },
        },
        {
          type: "emit_inbound",
          label: "thread/name/set",
          frame:
            response === "result"
              ? { id, result: {} }
              : { id, error: { code: -32601, message: "Method not found" } },
        },
      ];
      const turn = (
        id: number,
        nativeTurnId: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => {
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        return [
          withReplayRequestId(entries[5]!, id),
          withReplayRequestId(entries[6]!, id),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ];
      };
      const names: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-thread-name",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...nameSet(3, CODEX_TEST_THREAD_TITLE, "error"),
            ...turn(4, "thread-name-turn-1"),
            ...nameSet(5, CODEX_TEST_THREAD_TITLE, "result"),
            ...turn(6, "thread-name-turn-2"),
            ...turn(7, "thread-name-turn-3"),
            ...nameSet(8, "Renamed", "result"),
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/name/set") names.push(params);
          }),
      );
      const now = yield* DateTime.now;
      for (const ordinal of [1, 2, 3]) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`thread-name-${ordinal}`),
            text: "work",
          }),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
        });
        yield* harness.awaitTerminal(ordinal);
      }
      const applyThreadTitle = harness.runtime.applyThreadTitle;
      assert.isDefined(applyThreadTitle);
      for (const title of ["Renamed", "Renamed"]) {
        yield* applyThreadTitle({ providerThread: harness.providerThread, title });
      }

      assert.deepEqual(names, [
        { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
        { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
        { threadId: nativeThreadId, name: "Renamed" },
      ]);
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["completed", "completed", "completed"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("signs a Codex MCP server in only while it isn't connected in the thread", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-sign-in-thread";
      const status = (
        id: number,
        runtimeStatus: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "mcpServerStatus/list",
          frame: {
            id,
            method: "mcpServerStatus/list",
            params: { serverName: "linear", threadId: nativeThreadId, detail: "toolsAndAuthOnly" },
          },
        },
        {
          type: "emit_inbound",
          label: "mcpServerStatus/list",
          frame: {
            id,
            result: {
              data: [
                {
                  name: "linear",
                  runtimeStatus,
                  authStatus: "oAuth",
                  tools: {},
                  resources: [],
                  resourceTemplates: [],
                },
              ],
            },
          },
        },
      ];
      const authorizationUrl =
        "https://linear.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fcallback%2Fabc&state=s1";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-sign-in",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...status(3, "connected"),
            ...status(4, "authenticationRequired"),
            {
              type: "expect_outbound",
              label: "mcpServer/oauth/login",
              frame: {
                id: 5,
                method: "mcpServer/oauth/login",
                params: { name: "linear", threadId: nativeThreadId, timeoutSecs: 300 },
              },
            },
            {
              type: "emit_inbound",
              label: "mcpServer/oauth/login",
              frame: { id: 5, result: { authorizationUrl } },
            },
            // A browser on Codex's machine reached its callback page before anything was pasted.
            {
              type: "emit_inbound",
              label: "mcpServer/oauthLogin/completed",
              frame: {
                method: "mcpServer/oauthLogin/completed",
                params: { name: "linear", threadId: nativeThreadId, success: true },
              },
            },
          ],
        }),
      );
      const mcpSignIn = harness.runtime.mcpSignIn;
      assert.isDefined(mcpSignIn);
      const input = { providerThread: harness.providerThread, server: "linear" };
      assert.deepEqual(yield* mcpSignIn.start(input), { authorizationUrl: null });
      assert.deepEqual(yield* mcpSignIn.start(input), { authorizationUrl });
      yield* mcpSignIn.complete({
        ...input,
        callbackUrl: "127.0.0.1:50123/callback/abc?code=c1&state=s1",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("delivers a pasted sign-in address to Codex without recording it", () => {
    const spans: Array<unknown> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          spans.push([span.name, [...span.attributes], span.events]);
          end(endTime, exit);
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      const nativeThreadId = "mcp-pasted-sign-in-thread";
      const reached = yield* Deferred.make<string>();
      const port = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const server = NodeHttp.createServer((request, response) => {
            response.end();
            Deferred.doneUnsafe(reached, Effect.succeed(request.url ?? ""));
          });
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      ).pipe(Effect.map((server) => (server.address() as { port: number }).port));
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const authorizationUrl = `https://linear.example/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=pasted-state`;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-pasted-sign-in",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              label: "mcpServerStatus/list",
              frame: {
                id: 3,
                method: "mcpServerStatus/list",
                params: {
                  serverName: "linear",
                  threadId: nativeThreadId,
                  detail: "toolsAndAuthOnly",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "mcpServerStatus/list",
              frame: { id: 3, result: { data: [] } },
            },
            {
              type: "expect_outbound",
              label: "mcpServer/oauth/login",
              frame: {
                id: 4,
                method: "mcpServer/oauth/login",
                params: { name: "linear", threadId: nativeThreadId, timeoutSecs: 300 },
              },
            },
            {
              type: "emit_inbound",
              label: "mcpServer/oauth/login",
              frame: { id: 4, result: { authorizationUrl } },
            },
            {
              type: "emit_inbound",
              label: "mcpServer/oauthLogin/completed",
              frame: {
                method: "mcpServer/oauthLogin/completed",
                params: { name: "linear", threadId: nativeThreadId, success: true },
              },
            },
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "mcpServer/oauthLogin/completed"
            ? Deferred.await(reached).pipe(Effect.asVoid)
            : Effect.void,
      );
      const { mcpSignIn } = harness.runtime;
      assert.isDefined(mcpSignIn);
      const input = { providerThread: harness.providerThread, server: "linear" };
      yield* mcpSignIn.start(input);
      yield* mcpSignIn.complete({
        ...input,
        callbackUrl: `${redirectUri}?code=pasted-code&state=pasted-state`,
      });
      assert.equal(yield* Deferred.await(reached), "/callback?code=pasted-code&state=pasted-state");
      const recorded = JSON.stringify(spans, (_, value: unknown) =>
        typeof value === "bigint" ? String(value) : value,
      );
      assert.include(recorded, "CodexAdapterV2.mcpSignIn.complete");
      assert.notMatch(recorded, /pasted-(?:code|state)/);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(Tracer.Tracer, tracer),
        ),
      ),
    );
  });

  it.effect("replaces a sign-in in the same thread and frees the server when it expires", () =>
    Effect.gen(function* () {
      const [first, second] = ["sign-in-first", "sign-in-second"] as const;
      const authorizationUrl = (state: string) =>
        `https://linear.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fcallback&state=${state}`;
      const started = (
        id: number,
        thread: string,
        state = thread,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "mcpServerStatus/list",
          frame: {
            id,
            method: "mcpServerStatus/list",
            params: { serverName: "linear", threadId: thread, detail: "toolsAndAuthOnly" },
          },
        },
        {
          type: "emit_inbound",
          label: "mcpServerStatus/list",
          frame: { id, result: { data: [] } },
        },
        {
          type: "expect_outbound",
          label: "mcpServer/oauth/login",
          frame: {
            id: id + 1,
            method: "mcpServer/oauth/login",
            params: { name: "linear", threadId: thread, timeoutSecs: 300 },
          },
        },
        {
          type: "emit_inbound",
          label: "mcpServer/oauth/login",
          frame: { id: id + 1, result: { authorizationUrl: authorizationUrl(state) } },
        },
      ];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-abandoned-sign-in",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: first,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...started(3, first),
            ...started(5, first, "replacement"),
            ...started(7, second),
          ],
        }),
      );
      const { mcpSignIn } = harness.runtime;
      assert.isDefined(mcpSignIn);
      const input = { providerThread: harness.providerThread, server: "linear" };
      const other = {
        ...input,
        providerThread: {
          ...harness.providerThread,
          id: ProviderThreadId.make("provider-thread-second"),
          nativeThreadRef: { ...harness.providerThread.nativeThreadRef!, nativeId: second },
        },
      };
      yield* mcpSignIn.start(input);
      const refused = yield* mcpSignIn.start(other).pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.include(refused.failure, {
          detail: "Another conversation is signing in to linear. Try again when it finishes.",
        });
      }
      assert.deepEqual(yield* mcpSignIn.start(input), {
        authorizationUrl: authorizationUrl("replacement"),
      });
      const stale = yield* Effect.flip(
        mcpSignIn.complete({
          ...input,
          callbackUrl: `http://127.0.0.1:50123/callback?code=c1&state=${first}`,
        }),
      );
      assert.include(stale, {
        detail:
          "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      });
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(yield* mcpSignIn.start(other), {
        authorizationUrl: authorizationUrl(second),
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["before", "during", "before, with its notice dismissed,"] as const)(
    "surfaces a user MCP server that fails to start %s the turn, with a sign-in when it needs one",
    (timing) =>
      Effect.gen(function* () {
        // During the turn, the gateway also says example_mcp waits on T3's own sign-in.
        const relayed = timing === "during";
        const dismissed = timing === "before, with its notice dismissed,";
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          dismissedMcpSignIns: dismissed ? ["example_mcp", "login_mcp"] : [],
        });
        const nativeThreadId = "mcp-startup-failed-thread";
        const nativeTurnId = "mcp-startup-failed-turn";
        const startupError =
          "MCP client for `example_mcp` failed to start: MCP startup failed: handshaking with MCP server failed";
        const startup: Array<CodexReplay.CodexAppServerReplayEntry> = [
          {
            type: "emit_inbound",
            label: "mcp-starting",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "example_mcp",
                status: "starting",
                error: null,
                failureReason: null,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "mcp-failed",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "example_mcp",
                status: "failed",
                error: startupError,
                failureReason: null,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "mcp-not-logged-in",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "login_mcp",
                status: "failed",
                // Verbatim from codex-cli 0.171.0, which sets no failureReason for it.
                error:
                  "The login_mcp MCP server is not logged in. Run `codex mcp login login_mcp`.",
                failureReason: null,
              },
            },
          },
        ];
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "use example_mcp",
        });
        const turnStart = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-mcp-startup-failed",
          entries: [
            ...(!relayed
              ? [...preamble.slice(0, turnStart), ...startup, ...preamble.slice(turnStart)]
              : [...preamble, ...startup]),
            {
              type: "emit_inbound",
              label: "complete",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        let relayedThread: ThreadId | undefined;
        const harness = yield* makeCodexReplayHarness(
          transcript,
          undefined,
          undefined,
          undefined,
          // Once the turn runs: a session known earlier would change how the turn starts.
          (entry) =>
            entry.label !== "mcp-starting" || relayedThread === undefined
              ? Effect.void
              : sessions.set({
                  environmentId: EnvironmentId.make("environment-codex-gateway"),
                  threadId: relayedThread,
                  providerSessionId: "provider-session-codex-gateway",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  endpoint: "http://127.0.0.1:43123/mcp",
                  authorizationHeader: "Bearer secret-codex-token",
                  browserToolsAvailable: true,
                  gatewaySignInRequired: (server) => Effect.succeed(server === "example_mcp"),
                }),
        );
        if (relayed) relayedThread = harness.threadId;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("mcp-startup-failed-attempt"),
            text: "use example_mcp",
          }),
        );
        yield* harness.firstTerminal;
        const notices = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [[event.turnItem.title, event.turnItem.mcpSignIn?.server ?? null]]
            : [],
        );
        assert.deepEqual(notices, [
          ["MCP server example_mcp failed to start", relayed ? "example_mcp" : null],
          ...(dismissed ? [] : [["MCP server login_mcp failed to start", "login_mcp"]]),
        ]);
        // Settings lists both, and only what it lists without a sign-in may leave the thread.
        const { threadId, providerThread } = harness;
        const signIn = { threadId, providerThreadId: providerThread.id };
        assert.deepEqual(
          (yield* sessions.startupFailures).map((failure) => [
            failure.name,
            failure.definedBy,
            failure.signIn ?? failure.detail,
          ]),
          [
            ["example_mcp", "agent", relayed ? signIn : startupError],
            ["login_mcp", "agent", signIn],
          ],
        );
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.mcpStartupFailures !== undefined
              ? [[event.turnItem.message, event.turnItem.mcpStartupFailures]]
              : [],
          ),
          relayed ? [] : [[startupError, [mcpFailureKey((yield* sessions.startupFailures)[0]!)]]],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  // regression: upstream issue 66532
  it.effect("stops holding an MCP startup failure once its thread is no longer loaded", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-unload-thread";
      const nativeTurnId = "mcp-unload-turn";
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const open = (threadId: ThreadId) =>
        sessions.set({
          environmentId: EnvironmentId.make("test"),
          threadId,
          providerSessionId: `provider-session-${threadId}`,
          providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: false,
        });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-startup-unload",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "use docs" }),
            {
              type: "emit_inbound",
              label: "mcp-failed",
              frame: {
                method: "mcpServer/startupStatus/updated",
                params: {
                  threadId: nativeThreadId,
                  name: "docs",
                  status: "failed",
                  error: "MCP client for `docs` failed to start",
                  failureReason: null,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "complete",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
            {
              type: "expect_outbound",
              label: "unsubscribe",
              frame: { id: 4, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
            },
            {
              type: "emit_inbound",
              label: "unsubscribe result",
              frame: { id: 4, result: { status: "unsubscribed" } },
            },
            {
              type: "emit_inbound",
              label: "thread closed",
              frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
            },
          ],
        }),
      );
      const sibling = ThreadId.make("thread-codex-mcp-startup-unload-sibling");
      yield* open(sibling);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-unload-attempt"),
          text: "use docs",
        }),
      );
      yield* harness.firstTerminal;
      yield* open(harness.threadId);
      const failuresAfterSiblingReady = sessions
        .reportStartup(sibling, CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID, "docs", null)
        .pipe(
          Effect.andThen(sessions.startupFailures),
          Effect.map((rows) => rows.map((row) => row.name)),
        );
      assert.deepEqual(yield* failuresAfterSiblingReady, ["docs"]);
      yield* harness.runtime.unloadThread!({
        providerThread: harness.providerThread,
        awaitClosed: true,
      });
      assert.deepEqual(yield* failuresAfterSiblingReady, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { platform: "win32", notices: 1 },
    { platform: "linux", notices: 0 },
  ] as const)(
    "explains a Windows sandbox setup failure once per turn on $platform",
    ({ platform, notices }) =>
      Effect.gen(function* () {
        const nativeThreadId = "sandbox-setup-thread";
        const nativeTurnId = "sandbox-setup-turn";
        const prompt = "check the folder";
        const failedCommand = (id: string): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label: `${id} failed`,
          frame: {
            method: "item/completed",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              // Copied from codex-cli 0.179.0 in a folder the user does not own.
              item: {
                type: "commandExecution",
                id,
                pluginId: null,
                scriptPath: null,
                command: "pwsh.exe -Command 'Test-Path .'",
                cwd: "C:\\work\\project",
                processId: null,
                source: "unifiedExecStartup",
                status: "failed",
                commandActions: [{ type: "unknown", command: "Test-Path ." }],
                aggregatedOutput:
                  "Failed to create unified exec process: helper_unknown_error: setup refresh had errors",
                exitCode: -1,
                durationMs: 0,
              },
              completedAtMs: 1,
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-windows-sandbox-setup-failed",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              failedCommand("exec-1"),
              failedCommand("exec-2"),
              {
                type: "emit_inbound",
                label: "complete",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const turn = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("sandbox-setup-attempt"),
          text: prompt,
        });
        yield* harness.runtime.startTurn(turn);
        yield* harness.firstTerminal;
        const folders = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.windowsSandboxSetup?.folder]
            : [],
        );
        assert.deepEqual(folders, Array(notices).fill(turn.runtimePolicy.cwd));
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("shows a repeated MCP startup failure once per thread until the server recovers", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-startup-repeat-thread";
      const prompt = "use the tools";
      const status = (
        name: string,
        value: "ready" | "failed",
        error = `MCP client for \`${name}\` failed to start: MCP startup failed: No such file or directory (os error 2)`,
      ) =>
        ({
          type: "emit_inbound",
          label: `mcp-${name}-${value}`,
          frame: {
            method: "mcpServer/startupStatus/updated",
            params: {
              threadId: nativeThreadId,
              name,
              status: value,
              error: value === "failed" ? error : null,
              failureReason: null,
            },
          },
        }) satisfies CodexReplay.CodexAppServerReplayEntry;
      const completed = (nativeTurnId: string): CodexReplay.CodexAppServerReplayEntry => ({
        type: "emit_inbound",
        label: `${nativeTurnId} completed`,
        frame: {
          method: "turn/completed",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
          },
        },
      });
      const first = codexReplayPreamble({ nativeThreadId, nativeTurnId: "repeat-turn-1", prompt });
      const second = codexReplayPreamble({ nativeThreadId, nativeTurnId: "repeat-turn-2", prompt });
      const third = codexReplayPreamble({ nativeThreadId, nativeTurnId: "repeat-turn-3", prompt });
      const turnStart = first.findIndex(
        (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-startup-repeat",
          entries: [
            ...first.slice(0, turnStart),
            status("computer-use", "failed"),
            status("flaky", "failed"),
            ...first.slice(turnStart),
            completed("repeat-turn-1"),
            // A resume after an idle unload starts the thread's servers again.
            status("computer-use", "failed"),
            status("flaky", "ready"),
            status("flaky", "failed"),
            status("other", "failed", "boom at https://me:key@other.test/mcp?token=abc"),
            status("t3-code", "failed"),
            ...second.slice(5, 7).map((entry) => withReplayRequestId(entry, 4)),
            completed("repeat-turn-2"),
            status("computer-use", "ready"),
            ...third.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
            completed("repeat-turn-3"),
          ],
        }),
      );
      const turn = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("mcp-startup-repeat-attempt-1"),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turn);
      yield* harness.awaitTerminal(1);
      yield* harness.runtime.startTurn({
        ...turn,
        runId: RunId.make("mcp-startup-repeat-run-2"),
        attemptId: RunAttemptId.make("mcp-startup-repeat-attempt-2"),
        rootNodeId: NodeId.make("mcp-startup-repeat-root-2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
      });
      yield* harness.awaitTerminal(2);
      const notices = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [`${event.turnItem.runId}: ${event.turnItem.title}`]
          : [],
      );
      assert.deepEqual(notices, [
        `${turn.runId}: MCP server computer-use failed to start`,
        `${turn.runId}: MCP server flaky failed to start`,
        "mcp-startup-repeat-run-2: MCP server flaky failed to start",
        "mcp-startup-repeat-run-2: MCP server other failed to start",
        "mcp-startup-repeat-run-2: MCP server t3-code failed to start",
      ]);
      assert.include(JSON.stringify(harness.events), "MCP server other failed to start.");
      assert.notMatch(JSON.stringify(harness.events), /me:key|token=abc|boom/);
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const failed = (yield* sessions.startupFailures).map(({ name, detail }) => [name, detail]);
      assert.deepEqual(
        failed.map(([name]) => name),
        ["computer-use", "flaky", "other"],
      );
      assert.equal(failed[2]?.[1], "MCP server other failed to start.");
      yield* harness.runtime.startTurn({
        ...turn,
        runId: RunId.make("mcp-startup-repeat-run-3"),
        attemptId: RunAttemptId.make("mcp-startup-repeat-attempt-3"),
        rootNodeId: NodeId.make("mcp-startup-repeat-root-3"),
        runOrdinal: 3,
        providerTurnOrdinal: 3,
      });
      yield* harness.awaitTerminal(3);
      assert.deepEqual(
        (yield* sessions.startupFailures).map(({ name }) => name),
        ["flaky", "other"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("reports MCP servers starting only until the thread's turn opens", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-startup-phase-thread";
      const nativeTurnId = "mcp-startup-phase-turn";
      const status = (name: string, value: "starting" | "ready" | "failed") =>
        ({
          type: "emit_inbound",
          label: `mcp-${name}-${value}`,
          frame: {
            method: "mcpServer/startupStatus/updated",
            params: {
              threadId: nativeThreadId,
              name,
              status: value,
              error: value === "failed" ? "boom" : null,
              failureReason: null,
            },
          },
        }) satisfies CodexReplay.CodexAppServerReplayEntry;
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId,
        prompt: "use the tools",
      });
      // Recorded Codex reports `starting` while turn/start is in flight and `ready` after the turn runs.
      const turnStart =
        preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        ) + 1;
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-mcp-startup-phase",
        entries: [
          ...preamble.slice(0, turnStart),
          status("docs", "starting"),
          status("search", "starting"),
          ...preamble.slice(turnStart),
          // Codex may answer without these, so once the turn is open they are not startup.
          status("late", "starting"),
          status("docs", "ready"),
          status("search", "failed"),
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      let runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
      // Turn start republishes the session record, so it must carry the phase until the turn opens.
      const reported = yield* Deferred.make<void>();
      let republished: OrchestrationV2ProviderSession | undefined;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "provider_session.updated" &&
          event.providerSession.startupPhase !== undefined
            ? Deferred.succeed(reported, undefined)
            : Effect.void,
        undefined,
        undefined,
        (entry) =>
          entry.label === "turn/start"
            ? Deferred.await(reported).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    republished = runtime?.providerSession;
                  }),
                ),
              )
            : Effect.void,
      );
      runtime = harness.runtime;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-startup-phase-attempt"),
          text: "use the tools",
        }),
      );
      yield* harness.firstTerminal;
      const updates = harness.events.flatMap((event) =>
        event.type === "provider_session.updated"
          ? [
              event.providerSession.startupPhase === undefined
                ? null
                : `${event.providerSession.startupPhase} for ${event.providerSession.startupPhaseThreadId}`,
            ]
          : event.type === "provider_turn.updated" && event.providerTurn.status === "running"
            ? ["turn running"]
            : [],
      );
      assert.deepEqual(updates, [`mcp for ${harness.threadId}`, null, "turn running"]);
      assert.equal(republished?.startupPhase, "mcp");
      assert.equal(republished?.startupPhaseThreadId, harness.threadId);
      assert.isUndefined(harness.runtime.providerSession.startupPhase);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("stops asking for commands the user allowed for the session", () =>
    Effect.gen(function* () {
      const nativeThreadId = "session-approval-thread";
      const turnIds = [
        "session-approval-turn-1",
        "session-approval-turn-2",
        "session-approval-turn-3",
      ];
      const turnPolicies = {
        "approval-required": {
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "readOnly" },
        },
        "full-access": {
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
      } as const;
      const turnModes = ["approval-required", "full-access", "approval-required"] as const;
      const turnText = (index: number) => `Review round ${index + 1}.`;
      const startTurn = (index: number): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: `turn ${index + 1} turn/start`,
          frame: {
            id: 3 + index,
            method: "turn/start",
            params: {
              threadId: nativeThreadId,
              input: [{ type: "text", text: turnText(index) }],
              cwd: "/workspace",
              model: "gpt-5.4",
              ...turnPolicies[turnModes[index]!],
              summary: "auto",
              collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
            },
          },
        },
        {
          type: "emit_inbound",
          label: `turn ${index + 1} turn/start`,
          frame: {
            id: 3 + index,
            result: { turn: makeCodexReplayTurn({ id: turnIds[index]!, status: "inProgress" }) },
          },
        },
        turnEvent("turn/started", turnIds[index]!),
      ];
      const approval = (input: {
        readonly id: number;
        readonly turnId: string;
        readonly kind: "commandExecution" | "fileChange";
        readonly itemId: string;
        readonly decision: string;
      }): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "emit_inbound",
          label: `${input.itemId} approval`,
          frame: {
            id: input.id,
            method: `item/${input.kind}/requestApproval`,
            params: {
              threadId: nativeThreadId,
              turnId: input.turnId,
              itemId: input.itemId,
              startedAtMs: 1782622441000,
              ...(input.kind === "commandExecution" ? { command: `cat ${input.itemId}` } : {}),
            },
          },
        },
        {
          type: "expect_outbound",
          label: `${input.itemId} decision`,
          frame: { id: input.id, result: { decision: input.decision } },
        },
      ];
      const turnEvent = (
        method: "turn/started" | "turn/completed",
        turnId: string,
      ): CodexReplay.CodexAppServerReplayEntry => ({
        type: "emit_inbound",
        label: `${turnId} ${method}`,
        frame: {
          method,
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({
              id: turnId,
              status: method === "turn/started" ? "inProgress" : "completed",
            }),
          },
        },
      });
      const [patchRequest, patchDecision] = approval({
        id: 102,
        turnId: turnIds[0]!,
        kind: "fileChange",
        itemId: "first-patch",
        decision: "acceptForSession",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-session-approvals",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: turnIds[0]!,
            prompt: turnText(0),
          }).slice(0, -3),
          ...startTurn(0),
          ...approval({
            id: 100,
            turnId: turnIds[0]!,
            kind: "commandExecution",
            itemId: "first-command",
            decision: "acceptForSession",
          }),
          patchRequest!,
          ...approval({
            id: 101,
            turnId: turnIds[0]!,
            kind: "commandExecution",
            itemId: "second-command",
            decision: "acceptForSession",
          }),
          turnEvent("turn/completed", turnIds[0]!),
          ...startTurn(1),
          patchDecision!,
          turnEvent("turn/completed", turnIds[1]!),
          ...startTurn(2),
          ...approval({
            id: 103,
            turnId: turnIds[2]!,
            kind: "commandExecution",
            itemId: "third-command",
            decision: "accept",
          }),
          ...approval({
            id: 104,
            turnId: turnIds[2]!,
            kind: "fileChange",
            itemId: "second-patch",
            decision: "accept",
          }),
          turnEvent("turn/completed", turnIds[2]!),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const requests = () => [
        ...new Map(
          harness.events.flatMap((event) =>
            event.type === "runtime_request.updated"
              ? [[event.runtimeRequest.id, event.runtimeRequest] as const]
              : [],
          ),
        ).values(),
      ];
      const answer = (
        count: number,
        kind: "command" | "file-change",
        decision: ProviderApprovalDecision,
      ) =>
        Effect.gen(function* () {
          yield* harness.until(() => requests().length === count);
          const request = requests()[count - 1]!;
          assert.equal(request.kind, kind);
          yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
        });

      const runTurn = (index: number) =>
        Effect.gen(function* () {
          yield* harness.runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`session-approvals-${index + 1}`),
              text: turnText(index),
            }),
            runOrdinal: index + 1,
            providerTurnOrdinal: index + 1,
            runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: turnModes[index]! },
          });
        });

      yield* runTurn(0);
      yield* answer(1, "command", "acceptForSession");
      yield* harness.until(() => requests().length === 2);
      yield* harness.awaitTerminal(1);
      yield* runTurn(1);
      yield* answer(2, "file-change", "acceptForSession");
      yield* harness.awaitTerminal(2);
      yield* runTurn(2);
      yield* answer(3, "command", "accept");
      yield* answer(4, "file-change", "accept");
      yield* harness.awaitTerminal(3);
      assert.lengthOf(requests(), 4);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("preserves T3 context on the wire and restores it after compaction", () =>
    Effect.gen(function* () {
      const nativeThreadId = "context-thread";
      const nativeTurnId = "context-turn";
      // An explicit Standard must reach Codex, or Codex falls back to Daybreak.
      const modelSelection = {
        ...CODEX_TEST_MODEL_SELECTION,
        options: [{ id: "cyberAccessProgram", value: "standard" }],
      };
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection,
        hasT3Mcp: true,
        cyberAccess: { defaultProgram: "daybreakBlue" },
      });
      assert.include(
        params.additionalContext?.t3_code_orchestration_01?.value ?? "",
        "delegate_task",
      );
      const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
      const transcript = makeCodexReplayTranscript({
        scenario: "restore-context",
        entries: [
          ...entries.slice(0, 5),
          {
            type: "expect_outbound",
            label: "context turn",
            frame: { id: 3, method: "turn/start", params },
          },
          ...entries.slice(6),
          {
            type: "emit_inbound",
            label: "compacted",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: { type: "contextCompaction", id: "compact-context" },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "done",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
          {
            type: "expect_outbound",
            label: "restore context",
            frame: {
              id: 4,
              method: "thread/inject_items",
              params: {
                threadId: nativeThreadId,
                items: Object.entries(params.additionalContext ?? {}).map(([key, entry]) => ({
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                })),
              },
            },
          },
          { type: "emit_inbound", label: "restored", frame: { id: 4, result: {} } },
        ],
      });
      // Codex queues items injected mid-turn as pending input and samples again.
      const wireOrder: Array<string> = [];
      const restoreRequested = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        (method) =>
          method === "thread/inject_items"
            ? Effect.sync(() => wireOrder.push(method)).pipe(
                Effect.andThen(Deferred.succeed(restoreRequested, undefined)),
              )
            : Effect.void,
        undefined,
        undefined,
        undefined,
        undefined,
        (method) =>
          Effect.sync(() => {
            if (method === "item/completed" || method === "turn/completed") wireOrder.push(method);
          }),
        Effect.succeed<ReadonlyArray<ServerProviderModel>>([
          {
            slug: modelSelection.model,
            name: modelSelection.model,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "cyberAccessProgram",
                  label: "Cyber Access",
                  type: "select",
                  options: [
                    { id: "standard", label: "Standard" },
                    { id: "daybreakBlue", label: "Daybreak Blue", isDefault: true },
                  ],
                  currentValue: "daybreakBlue",
                },
              ],
            },
          },
        ]),
      );
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test"),
        threadId: harness.threadId,
        providerSessionId: "context-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("context-attempt"),
          text: "work",
        }),
        modelSelection,
      });
      yield* harness.firstTerminal;
      yield* Deferred.await(restoreRequested);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.deepEqual(
        wireOrder,
        ["item/completed", "turn/completed", "thread/inject_items"],
        "restored T3 context while the compacting native turn was still running",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // Codex 0.171 keeps additionalContext in the compacted history, so a restore sends it twice.
  it.effect("does not restore T3 context that Codex kept through compaction", () =>
    Effect.gen(function* () {
      const nativeThreadId = "kept-context-thread";
      const nativeTurnId = "kept-context-turn";
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        hasT3Mcp: true,
      });
      const entries = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId,
        prompt: "work",
        mcpToolRefresh: true,
      }).map((entry) =>
        entry.type === "emit_inbound" && entry.label === "initialize"
          ? {
              ...entry,
              frame: {
                id: 1,
                result: {
                  userAgent: "T3 Code/0.171.0",
                  codexHome: "/tmp/codex-home",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            }
          : entry,
      );
      const transcript = makeCodexReplayTranscript({
        scenario: "kept-context",
        entries: [
          ...entries.slice(0, 5),
          {
            type: "expect_outbound",
            label: "context turn",
            frame: { id: 3, method: "turn/start", params },
          },
          ...entries.slice(6),
          {
            type: "emit_inbound",
            label: "compacted",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: { type: "contextCompaction", id: "compact-kept" },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "done",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const requested: Array<string> = [];
      const harness = yield* makeCodexReplayHarness(transcript, undefined, (method) =>
        Effect.sync(() => requested.push(method)),
      );
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test"),
        threadId: harness.threadId,
        providerSessionId: "kept-context-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("kept-context-attempt"),
          text: "work",
        }),
      );
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.notInclude(
        requested,
        "thread/inject_items",
        "injected T3 context that Codex kept in its compacted history",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["starts late", "never starts"])(
    "keeps a stopped compaction that %s out of the next message",
    (scenario) =>
      Effect.gen(function* () {
        const nativeThreadId = "stopped-compact-thread";
        const lateTurnId = "late-compact-turn";
        const nextTurnId = "next-turn";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: nextTurnId,
          prompt: "Next question.",
        });
        const completed = (id: string, status: "completed" | "interrupted") => ({
          type: "emit_inbound" as const,
          label: `completed ${id}`,
          frame: {
            method: "turn/completed",
            params: { threadId: nativeThreadId, turn: makeCodexReplayTurn({ id, status }) },
          },
        });
        const exchange = (
          id: number,
          method: string,
          params: unknown,
          result: unknown = {},
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          { type: "expect_outbound", label: method, frame: { id, method, params } },
          { type: "emit_inbound", label: method, frame: { id, result } },
        ];
        const lateStart: Array<CodexReplay.CodexAppServerReplayEntry> = [
          {
            type: "emit_inbound",
            label: "late start",
            frame: {
              method: "turn/started",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: lateTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "expect_outbound",
            label: "interrupt",
            frame: {
              id: 6,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: lateTurnId },
            },
          },
          { type: "emit_inbound", label: "interrupt", frame: { id: 6, result: {} } },
          completed(lateTurnId, "interrupted"),
        ];
        const transcript = makeCodexReplayTranscript({
          scenario: `stopped-compaction-${scenario.replace(" ", "-")}`,
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "compact",
              frame: {
                id: 3,
                method: "thread/compact/start",
                params: { threadId: nativeThreadId },
              },
            },
            ...exchange(4, "thread/name/set", {
              threadId: nativeThreadId,
              name: CODEX_TEST_THREAD_TITLE,
            }),
            ...exchange(
              5,
              "config/read",
              { cwd: "/workspace", includeLayers: false },
              { config: {}, origins: {} },
            ),
            ...(scenario === "never starts" ? [] : lateStart),
            ...preamble.slice(5, 7).map((entry) => withReplayRequestId(entry, 7)),
            ...preamble.slice(7),
            completed(nextTurnId, "completed"),
          ],
        });
        const requested: Array<string> = [];
        const asked = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          undefined,
          (method) =>
            Effect.sync(() => requested.push(method)).pipe(
              Effect.andThen(
                method === "thread/compact/start"
                  ? Deferred.succeed(asked, undefined)
                  : Effect.void,
              ),
            ),
          undefined,
          (entry) => (entry.label === "late start" ? Deferred.await(started) : Effect.void),
        );
        const turnInput = Effect.fnUntraced(function* (text: string, ordinal: number) {
          const input = makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`stopped-compact-attempt-${ordinal}`),
            text,
          });
          return { ...input, runOrdinal: ordinal, providerTurnOrdinal: ordinal };
        });
        const compaction = yield* harness.runtime.compactThread!(
          yield* turnInput("/compact", 1),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(asked);
        yield* Fiber.interrupt(compaction);

        let offered = false;
        const next = yield* harness.runtime
          .startTurn({
            ...(yield* turnInput("Next question.", 2)),
            onPromptOffer: Effect.sync(() => {
              offered = true;
            }),
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        if (scenario === "never starts") {
          // The start reads config first, so its limit can begin after an adjustment.
          while (next.pollUnsafe() === undefined) yield* TestClock.adjust("31 seconds");
          const exit = yield* Fiber.join(next);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            assert.include(makeProviderFailure({ cause: error }).message, "stopped /compact");
            assert.isTrue(startLeftPromptUnsent(error));
          }
          assert.isFalse(offered, "the history handoff must not look maybe delivered");
          assert.notInclude(requested, "turn/start");
          return;
        }
        yield* Deferred.succeed(started, undefined);
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(next)));
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        assert.deepEqual(
          [
            ...new Set(
              harness.events.flatMap((event) =>
                event.type === "provider_turn.updated"
                  ? [event.providerTurn.nativeTurnRef?.nativeId]
                  : [],
              ),
            ),
          ],
          [nextTurnId],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("compacts Codex with the native RPC and completes the compaction turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "compact-thread";
      const nativeTurnId = "compact-turn";
      const item = { type: "contextCompaction", id: "compact-item" };
      const breakdown = (totalTokens: number, inputTokens = totalTokens) => ({
        totalTokens,
        inputTokens,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      });
      const usage = (last: ReturnType<typeof breakdown>) => ({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: nativeThreadId,
          turnId: nativeTurnId,
          tokenUsage: { total: breakdown(2_000_000), last, modelContextWindow: 200_000 },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "native-compaction",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "unused" }).slice(0, 5),
          {
            type: "expect_outbound",
            label: "compact",
            frame: {
              id: 3,
              method: "thread/compact/start",
              params: { threadId: nativeThreadId },
            },
          },
          { type: "emit_inbound", label: "compact", frame: { id: 3, result: {} } },
          {
            type: "emit_inbound",
            label: "start",
            frame: {
              method: "turn/started",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
              },
            },
          },
          { type: "emit_inbound", label: "usage-before", frame: usage(breakdown(175_000)) },
          ...(["item/started", "item/completed"] as const).flatMap((method) => [
            ...(method === "item/completed"
              ? [
                  {
                    type: "emit_inbound" as const,
                    label: "usage-after",
                    frame: usage(breakdown(19_000, 0)),
                  },
                ]
              : []),
            {
              type: "emit_inbound" as const,
              label: method,
              frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, item } },
            },
          ]),
          {
            type: "emit_inbound",
            label: "complete",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      assert.isDefined(harness.runtime.compactThread);
      yield* harness.runtime.compactThread!(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("compact-attempt"),
          text: "/compact",
        }),
      );
      yield* harness.firstTerminal;
      const items = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "compaction"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        items.map((entry) => entry.status),
        ["running", "completed"],
      );
      assert.equal(items[1]?.beforeTokenCount, 175_000);
      assert.equal(items[1]?.afterTokenCount, 19_000);
      assert.equal(items[0]?.id, items[1]?.id);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { itemType: "contextCompaction", outcome: "failed" },
    { itemType: "contextCompaction", outcome: "interrupted" },
    { itemType: "contextCompaction", outcome: "Stop" },
    { itemType: "webSearch", outcome: "completed" },
    { itemType: "webSearch", outcome: "failed" },
    { itemType: "webSearch", outcome: "interrupted" },
    { itemType: "webSearch", outcome: "Stop" },
  ] as const)(
    "settles unfinished $itemType on $outcome without changing completed items",
    ({ itemType, outcome }) =>
      Effect.gen(function* () {
        const nativeThreadId = "unfinished-item-thread";
        const nativeTurnId = "unfinished-item-turn";
        const error = {
          message: "Remote item stream disconnected",
          codexErrorInfo: "other",
          additionalDetails: null,
        };
        const transcript = makeCodexReplayTranscript({
          scenario: `unfinished-${itemType}-${outcome}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
            ...(
              [
                { method: "item/started", id: "completed-item", startedAtMs: 1782622441000 },
                { method: "item/completed", id: "completed-item", completedAtMs: 1782622442000 },
                { method: "item/started", id: "unfinished-item", startedAtMs: 1782622443000 },
              ] as const
            ).map(({ method, id, ...timestamps }) => ({
              type: "emit_inbound" as const,
              label: `${method}/${id}`,
              frame: {
                method,
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: {
                    type: itemType,
                    id,
                    ...(itemType === "webSearch" ? { query: "syy3code", action: null } : {}),
                  },
                  ...timestamps,
                },
              },
            })),
            ...(outcome === "Stop"
              ? [
                  {
                    type: "expect_outbound" as const,
                    label: "turn/interrupt",
                    frame: {
                      id: 4,
                      method: "turn/interrupt",
                      params: { threadId: nativeThreadId, turnId: nativeTurnId },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: "turn/interrupt/failed",
                    frame: { id: 4, error: { code: -32_000, message: "Interrupt failed" } },
                  },
                ]
              : [
                  {
                    type: "emit_inbound" as const,
                    label: "turn/completed",
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: {
                          ...makeCodexReplayTurn({ id: nativeTurnId, status: outcome }),
                          error: outcome === "failed" ? error : null,
                        },
                      },
                    },
                  },
                ]),
          ],
        });
        const itemStarted = yield* Deferred.make<ProviderTurnId>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "unfinished-item" &&
          event.turnItem.status === "running" &&
          event.turnItem.providerTurnId !== null
            ? Deferred.succeed(itemStarted, event.turnItem.providerTurnId)
            : Effect.void,
        );
        yield* TestClock.setTime(1782622445000);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`unfinished-${itemType}-${outcome}-attempt`),
            text: "Continue.",
          }),
        );
        if (outcome === "Stop") {
          const providerTurnId = yield* Deferred.await(itemStarted);
          const interrupt = yield* harness.runtime
            .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
            .pipe(Effect.exit);
          assert.equal(interrupt._tag, "Failure");
        }
        yield* harness.firstTerminal;
        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === (itemType === "webSearch" ? "web_search" : "compaction")
            ? [event.turnItem]
            : [],
        );
        const completed = items.filter((item) => item.nativeItemRef?.nativeId === "completed-item");
        const unfinished = items.filter(
          (item) => item.nativeItemRef?.nativeId === "unfinished-item",
        );
        const status =
          outcome === "completed" ? "cancelled" : outcome === "failed" ? "failed" : "interrupted";
        assert.deepEqual(
          unfinished.map((item) => item.status),
          ["running", status],
        );
        assert.equal(unfinished[0]?.id, unfinished[1]?.id);
        assert.deepEqual(unfinished[1]?.startedAt, DateTime.makeUnsafe(1782622443000));
        if (unfinished[1]?.type === "web_search") {
          assert.deepEqual(unfinished[1].patterns, ["syy3code"]);
          assert.deepEqual(
            harness.events.flatMap((event) =>
              event.type === "node.updated" &&
              event.node.nativeItemRef?.nativeId === "unfinished-item"
                ? [event.node.status]
                : [],
            ),
            ["running", status],
          );
        }
        assert.deepEqual(
          unfinished[1]?.completedAt,
          DateTime.makeUnsafe(outcome === "Stop" ? 1782622445000 : 1782622450000),
        );
        assert.deepEqual(
          completed.map((item) => item.status),
          ["running", "completed"],
        );
        assert.deepEqual(completed[1]?.startedAt, DateTime.makeUnsafe(1782622441000));
        assert.deepEqual(
          completed[1]?.completedAt,
          DateTime.makeUnsafe(itemType === "webSearch" ? 1782622445000 : 1782622442000),
        );
        assert.equal(
          harness.terminalEvents()[0]?.status,
          outcome === "Stop" ? "interrupted" : outcome,
        );
        if (outcome === "failed") {
          assert.equal(harness.terminalEvents()[0]?.failure?.message, error.message);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { hook: "stopped", status: "interrupted", expected: true },
    { hook: "completed", status: "interrupted", expected: false },
    { hook: "warning", status: "interrupted", expected: false },
    { hook: "empty", status: "interrupted", expected: false },
    { hook: "wrong-turn", status: "interrupted", expected: false },
    { hook: "wrong-thread", status: "interrupted", expected: false },
    { hook: "unscoped", status: "interrupted", expected: false },
    { hook: "stopped", status: "completed", expected: true },
    { hook: "stopped", status: "failed", expected: false },
  ] as const)(
    "correlates $hook hook output with a $status turn only",
    ({ hook, status, expected }) =>
      Effect.gen(function* () {
        const nativeThreadId = "hook-thread";
        const stopReason = "Save a current task checkpoint before compaction.";
        const hookCompleted = (turnId: string | null) => ({
          type: "emit_inbound" as const,
          label: "hook/completed",
          frame: {
            method: "hook/completed",
            params: {
              threadId: hook === "wrong-thread" ? "other-thread" : nativeThreadId,
              turnId: hook === "unscoped" ? null : hook === "wrong-turn" ? "other-turn" : turnId,
              run: {
                id: "checkpoint-hook",
                eventName: "preCompact",
                source: "project",
                sourcePath: "/workspace/.codex/hooks.json",
                scope: "turn",
                executionMode: "sync",
                handlerType: "command",
                displayOrder: 1,
                startedAt: 1782622440,
                status: hook === "completed" ? "completed" : "stopped",
                entries: [
                  { kind: "warning", text: "Unrelated hook diagnostic" },
                  {
                    kind: hook === "warning" ? "warning" : "stop",
                    text: hook === "empty" ? "  " : `\u001b[1m\u001b[31m${stopReason}\u001b[0m`,
                  },
                ],
              },
            },
          },
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `hook-stop-${hook}-${status}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "hook-turn", prompt: "work" }),
            hookCompleted("hook-turn"),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: "hook-turn", status }),
                },
              },
            },
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "next-turn", prompt: "work" })
              .slice(-3)
              .map((entry, index) => (index < 2 ? withReplayRequestId(entry, 4) : entry)),
            hookCompleted("hook-turn"),
            {
              type: "emit_inbound",
              label: "turn/completed/next",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: "next-turn", status: "interrupted" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        for (const turn of ["hook-turn", "next-turn"]) {
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(turn),
              text: "work",
            }),
          );
          yield* harness.awaitTerminal(turn === "hook-turn" ? 1 : 2);
        }
        assert.deepEqual(
          harness.terminalEvents().map((event) => ({
            status: event.status,
            reason: event.status === "failed" ? undefined : event.reason,
          })),
          [
            { status, reason: expected ? `preCompact hook (project): ${stopReason}` : undefined },
            { status: "interrupted", reason: undefined },
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  /** The notices one turn shows, latest version of each, after its hooks print these warnings. */
  const hookWarningNotices = Effect.fnUntraced(function* (
    runs: ReadonlyArray<ReadonlyArray<string>>,
  ) {
    const nativeThreadId = "hook-warning-thread";
    const nativeTurnId = "hook-warning-turn";
    const transcript = makeCodexReplayTranscript({
      scenario: "codex-hook-warning",
      entries: [
        ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
        ...runs.map((warnings) => ({
          type: "emit_inbound" as const,
          label: "hook/completed",
          frame: {
            method: "hook/completed",
            // Shape verbatim from codex-cli 0.174.0 for a hook printing {"systemMessage": ...}.
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              run: {
                id: "user-prompt-submit:0:/workspace/.codex/hooks.json",
                eventName: "userPromptSubmit",
                handlerType: "command",
                executionMode: "sync",
                scope: "turn",
                sourcePath: "/workspace/.codex/hooks.json",
                source: "project",
                displayOrder: 0,
                status: "completed",
                statusMessage: null,
                startedAt: 1782622440,
                completedAt: 1782622440,
                durationMs: 16,
                entries: warnings.map((text) => ({ kind: "warning", text })),
              },
            },
          },
        })),
        {
          type: "emit_inbound",
          label: "turn/completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        },
      ],
    });
    const harness = yield* makeCodexReplayHarness(transcript);
    yield* harness.runtime.startTurn(
      makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("hook-warning-attempt"),
        text: "work",
      }),
    );
    yield* harness.firstTerminal;
    assert.equal(harness.terminalEvents()[0]?.status, "completed");
    const notices = new Map<string, string>();
    for (const event of harness.events) {
      if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
        notices.set(event.turnItem.id, event.turnItem.message);
      }
    }
    return [...notices.values()];
  });
  const layerHookWarnings = Layer.mergeAll(
    IdAllocator.layer,
    layerAdapterServices,
    NodeServices.layer,
    NodeCrypto.layer,
  );

  // regression (upstream `51192`): a UserPromptSubmit hook's systemMessage warning never reached the chat
  it.effect("shows a completed hook's warning as a system notice, without control characters", () =>
    Effect.gen(function* () {
      const notices = yield* hookWarningNotices([
        [
          "Test hook warning",
          "\u001b[1m\u001b[38;2;166;227;161m[catellect]\u001b[0m \u001b[1mmain*\u001b[0m +25 -1 ?3",
          "\u001b]0;title\u0007a\u0000b\bc\u0007 \u202Efdp\u202C\u2066.exe\u2069\r\n\tnext\rother\u001bPprivate\npayload\u001b\\!",
        ],
      ]);
      assert.deepEqual(notices, [
        "Test hook warning\n[catellect] main* +25 -1 ?3\nabc fdp.exe\n\tnext\nother!",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerHookWarnings)),
  );

  it.effect("bounds the notices a hook that warns on every tool can add to a turn", () =>
    Effect.gen(function* () {
      const same = yield* hookWarningNotices(Array.from({ length: 30 }, () => ["Same warning"]));
      assert.deepEqual(same, ["Same warning (×30)"]);
    }).pipe(Effect.scoped, Effect.provide(layerHookWarnings)),
  );

  it.effect("folds a turn's further distinct hook warnings into one notice", () =>
    Effect.gen(function* () {
      const distinct = yield* hookWarningNotices(
        Array.from({ length: 30 }, (_, index) => [`Warning ${index + 1}`]),
      );
      assert.deepEqual(distinct, [
        ...Array.from({ length: 10 }, (_, index) => `Warning ${index + 1}`),
        "Warning 30",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerHookWarnings)),
  );

  it.effect("cuts a long hook warning short", () =>
    Effect.gen(function* () {
      const [notice] = yield* hookWarningNotices([["x".repeat(50_000)]]);
      assert.equal(notice, `${"x".repeat(2_000)}...`);
    }).pipe(Effect.scoped, Effect.provide(layerHookWarnings)),
  );

  // regression: #45895 with no effort selected, Codex fell back to config.toml's effort (`none`)
  it.effect("runs an unselected effort at the catalog default on thread/start and turn/start", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-catalog-default-effort";
        const nativeThreadId = `native-${scenario}`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: `turn-${scenario}`,
          prompt: "work",
          effort: "medium",
        }).map((entry) =>
          entry.type === "expect_outbound" && entry.label === "thread/start"
            ? {
                ...entry,
                frame: {
                  id: 2,
                  method: "thread/start",
                  params: {
                    config: {
                      ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                      model_reasoning_effort: "medium",
                    },
                  },
                },
              }
            : entry,
        );
        const requests = new Map<string, unknown>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...preamble,
              {
                type: "emit_inbound",
                label: "complete",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: `turn-${scenario}`, status: "completed" }),
                  },
                },
              },
            ],
          }),
          undefined,
          (method, params) => Effect.sync(() => requests.set(method, params)),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          Effect.succeed<ReadonlyArray<ServerProviderModel>>([
            {
              slug: CODEX_TEST_MODEL_SELECTION.model,
              name: CODEX_TEST_MODEL_SELECTION.model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium", isDefault: true },
                      { id: "high", label: "High" },
                    ],
                    currentValue: "medium",
                  },
                ],
              },
            },
          ]),
        );
        const threadStart = requests.get("thread/start") as {
          readonly config?: Record<string, unknown>;
        };
        assert.equal(threadStart.config?.["model_reasoning_effort"], "medium");
        assert.notProperty(threadStart.config, "features.async_compaction");
        assert.notProperty(threadStart.config, "suppress_unstable_features_warning");
        yield* harness.runtime
          .startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`${scenario}-attempt`),
              text: "work",
            }),
          )
          .pipe(Effect.ignore);
        const turnStart = requests.get("turn/start") as {
          readonly effort?: string;
          readonly collaborationMode?: {
            readonly settings?: { readonly reasoning_effort?: string };
          };
        };
        assert.equal(turnStart.effort, "medium");
        assert.equal(turnStart.collaborationMode?.settings?.reasoning_effort, "medium");
        yield* harness.firstTerminal;
        // Codex's reports replace the whole turn, so each one must carry the effort.
        const turns = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn] : [],
        );
        assert.deepEqual(
          turns.map(({ status, effort }) => ({ status, effort })),
          (["running", "completed"] as const).map((status) => ({
            status,
            effort: { id: "reasoningEffort", value: "medium" },
          })),
        );

        const compactingScenario = `${scenario}-background-compaction`;
        const compactingRequests = new Map<string, unknown>();
        yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: compactingScenario,
            entries: codexReplayPreamble({
              nativeThreadId: `native-${compactingScenario}`,
              nativeTurnId: `turn-${compactingScenario}`,
              prompt: "work",
              backgroundCompaction: true,
            }),
          }),
          undefined,
          (method, params) => Effect.sync(() => compactingRequests.set(method, params)),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          Effect.succeed(true),
        );
        const compactingThreadStart = compactingRequests.get("thread/start") as {
          readonly config?: Record<string, unknown>;
        };
        assert.equal(compactingThreadStart.config?.["features.async_compaction"], true);
        assert.equal(compactingThreadStart.config?.["suppress_unstable_features_warning"], true);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

  it.effect("resumes a provider thread without requesting or decoding its history", () =>
    Effect.gen(function* () {
      const scenario = "codex-resume-metadata";
      const nativeThreadId = `native-${scenario}-thread`;
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused-turn",
        prompt: "unused-prompt",
      }).slice(0, 5);
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...preamble,
          {
            type: "expect_outbound",
            label: "thread/resume",
            frame: {
              id: 3,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume",
            frame: { id: 3, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
          {
            type: "expect_outbound",
            label: "thread/resume without an app thread",
            frame: {
              id: 4,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume without an app thread",
            frame: { id: 4, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
          {
            type: "expect_outbound",
            label: "thread/resume with an explicit app thread",
            frame: {
              id: 5,
              method: "thread/resume",
              params: {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/resume with an explicit app thread",
            frame: { id: 5, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
          },
        ],
      });
      const resumeThreadEnvs: Array<unknown> = [];
      const startupPhases = yield* Queue.unbounded<string | null>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "provider_session.updated"
            ? Queue.offer(
                startupPhases,
                event.providerSession.startupPhase === undefined
                  ? null
                  : `${event.providerSession.startupPhase} for ${event.providerSession.startupPhaseThreadId}`,
              )
            : Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/resume") resumeThreadEnvs.push(threadEnvOf(params));
          }),
      );
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      yield* harness.runtime.resumeThread({
        providerThread: { ...harness.providerThread, appThreadId: null },
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const explicitThreadId = ThreadId.make(`thread-${scenario}-explicit`);
      yield* harness.runtime.resumeThread({
        threadId: explicitThreadId,
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });

      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.equal(resumed.status, "idle");
      assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
      assert.deepEqual(resumeThreadEnvs, [harness.threadId, undefined, explicitThreadId]);
      // Each resume is reported for its thread while Codex loads it; one with no app thread is not.
      assert.deepEqual(Array.from(yield* Queue.takeN(startupPhases, 4)), [
        `resume for ${harness.threadId}`,
        null,
        `resume for ${explicitThreadId}`,
        null,
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: a thread loaded without its effort ignored a higher turn/start effort
  it.effect("resumes and forks a thread at the selected reasoning effort", () =>
    Effect.gen(function* () {
      const nativeThreadId = "effort-source";
      const config = { ...CodexAdapterV2.CODEX_THREAD_CONFIG, model_reasoning_effort: "high" };
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        result: unknown,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, result } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-load-effort",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "effort-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(
            3,
            "thread/resume",
            { threadId: nativeThreadId, excludeTurns: true, config },
            { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
          ),
          ...exchange(
            4,
            "thread/fork",
            {
              threadId: nativeThreadId,
              lastTurnId: "native-turn-first",
              excludeTurns: true,
              config,
            },
            codexReplayThreadResult({
              nativeThreadId: "effort-fork",
              forkedFromId: nativeThreadId,
            }),
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const modelSelection = {
        ...CODEX_TEST_MODEL_SELECTION,
        options: [{ id: "reasoningEffort", value: "high" }],
      } satisfies ModelSelection;
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now: yield* DateTime.now,
      });
      yield* harness.runtime.forkThread({
        sourceProviderThread: harness.providerThread,
        sourceProviderTurns: [firstTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-effort-fork"),
        modelSelection,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #15389 archived native Codex sessions resume via thread/unarchive
  it.effect.each(
    (
      [
        ["recovers archived-session errors", "session saved-thread is archived", 0, ""],
        ["preserves missing-thread errors", "thread not found", 3, "thread not found"],
        [
          "propagates unarchive missing-thread errors",
          "session saved-thread is archived",
          4,
          "thread not found",
        ],
        [
          "does not retry archived errors twice",
          "session saved-thread is archived",
          5,
          "session saved-thread is archived",
        ],
      ] as const
    ).map(([name, resumeError, failAt, finalError]) => ({ name, resumeError, failAt, finalError })),
  )("$name", ({ name, resumeError, failAt, finalError }) =>
    Effect.gen(function* () {
      const nativeThreadId = "saved-thread";
      const params = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CodexAdapterV2.CODEX_THREAD_CONFIG,
      };
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5),
        {
          type: "expect_outbound",
          label: "resume archived thread",
          frame: { id: 3, method: "thread/resume", params },
        },
        {
          type: "emit_inbound",
          label: "resume error",
          frame: { id: 3, error: { code: -32600, message: resumeError } },
        },
      ];
      if (failAt !== 3) {
        entries.push(
          {
            type: "expect_outbound",
            label: "unarchive same thread",
            frame: { id: 4, method: "thread/unarchive", params: { threadId: nativeThreadId } },
          },
          {
            type: "emit_inbound",
            label: "unarchive result",
            frame:
              failAt === 4
                ? { id: 4, error: { code: -32600, message: finalError } }
                : { id: 4, result: { thread: { turns: [{ type: "unknown-history-item" }] } } },
          },
        );
      }
      if (failAt === 0 || failAt === 5) {
        entries.push(
          {
            type: "expect_outbound",
            label: "retry identical resume",
            frame: { id: 5, method: "thread/resume", params },
          },
          {
            type: "emit_inbound",
            label: "retry result",
            frame:
              failAt === 5
                ? { id: 5, error: { code: -32600, message: finalError } }
                : {
                    id: 5,
                    result: {
                      thread: {
                        id: nativeThreadId,
                        updatedAt: 1782622450,
                        turns: [{ type: "unknown-history-item" }],
                      },
                    },
                  },
          },
        );
      }
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario: name, entries }),
      );
      const resume = harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      if (failAt !== 0) {
        const error = yield* Effect.flip(resume);
        assert.equal(error._tag, "ProviderAdapterResumeThreadError");
        assert.nestedPropertyVal(error, "cause.errorMessage", finalError);
        assert.nestedPropertyVal(
          error,
          "cause.method",
          failAt === 4 ? "thread/unarchive" : "thread/resume",
        );
        // The thread start and the resume each read config first.
        assert.nestedPropertyVal(error, "cause.requestId", String(failAt + 2));
        return;
      }
      const resumed = yield* resume;
      assert.equal(resumed.id, harness.providerThread.id);
      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.deepEqual(
        resumed.nativeConversationHeadRef,
        harness.providerThread.nativeConversationHeadRef,
      );
      assert.equal(resumed.status, "idle");
      assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { request: "thread/start", message: requiredMcpFailure, shown: requiredMcpFailureShown },
    { request: "thread/resume", message: requiredMcpFailure, shown: requiredMcpFailureShown },
    { request: "thread/fork", message: requiredMcpFailure, shown: requiredMcpFailureShown },
    // Anything else Codex says stays as it is.
    { request: "thread/start", message: "model gpt-x not found", shown: "model gpt-x not found" },
  ])("fails $request with fixed text for a required MCP server", ({ request, message, shown }) =>
    Effect.gen(function* () {
      const nativeThreadId = "required-mcp-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused-turn",
        prompt: "unused-prompt",
      });
      const starts = request === "thread/start";
      const id = starts ? 2 : 3;
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...preamble.slice(0, starts ? 4 : 5),
        ...(starts
          ? []
          : [
              {
                type: "expect_outbound" as const,
                label: request,
                frame: {
                  id,
                  method: request,
                  params: {
                    threadId: nativeThreadId,
                    excludeTurns: true,
                    cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
                    model: CODEX_TEST_MODEL_SELECTION.model,
                    config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                  },
                },
              },
            ]),
        {
          type: "emit_inbound",
          label: "refused",
          frame: { id, error: { code: -32603, message, data: message } },
        },
      ];
      const harness = makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario: `codex-required-mcp-${request.slice(7)}`, entries }),
      );
      const failure = yield* Effect.gen(function* () {
        const { runtime, providerThread } = yield* harness;
        const target = {
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        };
        yield* request === "thread/resume"
          ? runtime.resumeThread({ providerThread, ...target })
          : runtime.forkThread({
              sourceProviderThread: providerThread,
              sourceProviderTurns: [],
              targetThreadId: ThreadId.make("required-mcp-fork"),
              ...target,
            });
      }).pipe(Effect.flip);
      const everything = NodeUtil.inspect(failure, { depth: Infinity });
      assert.include(everything, `errorMessage: '${shown}'`);
      assert.notInclude(everything, "answered-");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // thread/name/set waits for every resume on the app-server and holds its thread's next turn.
  it.effect.each([
    { name: "sends renames made during another thread's resume once it ends", abandon: false },
    // regression: a timed-out caller stops waiting, but the app-server keeps resuming.
    { name: "holds renames until a resume its caller abandoned ends", abandon: true },
    // regression: an app-server that never answers the abandoned resume must not hold renames.
    {
      name: "sends held renames once an abandoned resume passes its deadline",
      abandon: true,
      unanswered: true,
    },
  ])("$name", ({ abandon, unanswered = false }) =>
    Effect.gen(function* () {
      const nativeThreadId = "renamed-thread";
      const slowThreadId = "slow-resume-thread";
      const resumeSent = yield* Deferred.make<void>();
      const releaseResume = yield* Deferred.make<void>();
      const renameSent = yield* Deferred.make<void>();
      const turn = (
        id: number,
        nativeTurnId: string,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => {
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        return [
          withReplayRequestId(entries[5]!, id),
          withReplayRequestId(entries[6]!, id),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ];
      };
      const renames: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-rename-during-slow-resume",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "work",
            }).slice(0, 5),
            ...turn(3, "turn-before-resume"),
            {
              type: "expect_outbound",
              label: "slow resume",
              frame: {
                id: 4,
                method: "thread/resume",
                params: {
                  threadId: slowThreadId,
                  excludeTurns: true,
                  cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
                  model: CODEX_TEST_MODEL_SELECTION.model,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "slow resume received",
              frame: { method: "thread/closed", params: { threadId: "unrelated-thread" } },
            },
            ...turn(5, "turn-during-resume"),
            {
              type: "emit_inbound",
              label: "slow resume result",
              frame: {
                id: 4,
                result: { thread: { id: slowThreadId, updatedAt: 1782622450, turns: [] } },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/name/set",
              frame: {
                id: 6,
                method: "thread/name/set",
                params: { threadId: nativeThreadId, name: "Newest title" },
              },
            },
            { type: "emit_inbound", label: "thread/name/set", frame: { id: 6, result: {} } },
          ],
        }),
        undefined,
        (method, params) =>
          Effect.suspend(() => {
            if (method !== "thread/name/set" || !Deferred.isDoneUnsafe(resumeSent))
              return Effect.void;
            renames.push(params);
            return Deferred.succeed(renameSent, undefined);
          }),
        undefined,
        (entry) =>
          entry.label === "slow resume received"
            ? Deferred.succeed(resumeSent, undefined)
            : entry.label === "slow resume result"
              ? Deferred.await(releaseResume)
              : Effect.void,
      );
      const runTurn = Effect.fnUntraced(function* (ordinal: number) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`rename-during-resume-${ordinal}`),
            text: "work",
          }),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
        });
        yield* harness.awaitTerminal(ordinal);
      });
      yield* runTurn(1);
      const resuming = yield* harness.runtime
        .resumeThread({
          providerThread: {
            ...harness.providerThread,
            nativeThreadRef: { ...harness.providerThread.nativeThreadRef!, nativeId: slowThreadId },
          },
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(resumeSent);

      if (abandon) yield* Fiber.interrupt(resuming);

      yield* runTurn(2);
      const applyTitles = Effect.forEach(
        ["New title", "Newest title"],
        (title) =>
          harness.runtime.applyThreadTitle!({ providerThread: harness.providerThread, title }),
        { discard: true },
      );
      // A rename sent too early waits on the held resume result, so stop at the send.
      yield* Effect.raceFirst(applyTitles, Deferred.await(renameSent));
      assert.deepEqual(renames, []);

      if (unanswered) {
        const sent = yield* Deferred.await(renameSent).pipe(
          Effect.timeoutOption("5 minutes"),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(Option.isSome(yield* Fiber.join(sent)), "the held rename was never sent");
        assert.deepEqual(renames, [{ threadId: nativeThreadId, name: "Newest title" }]);
        const refused = yield* Effect.flip(
          harness.runtime.ensureThread({
            threadId: ThreadId.make("thread-after-unanswered-resume"),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        );
        assert.isTrue(
          Predicate.hasProperty(refused, "cause") &&
            Predicate.isTagged(refused.cause, "CodexAppServerRetiredError"),
          "the app-server that never answered the resume was not retired",
        );
        return;
      }
      yield* Deferred.succeed(releaseResume, undefined);
      if (!abandon) yield* Fiber.join(resuming);
      yield* Deferred.await(renameSent);
      assert.deepEqual(renames, [{ threadId: nativeThreadId, name: "Newest title" }]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #33747 Codex refuses thread/resume until an unsubscribed thread finishes closing
  it.effect.each([
    { name: "waits for thread/closed after a closing error", closedFirst: false },
    { name: "retries at once when the thread already closed", closedFirst: true },
  ])("$name", ({ name, closedFirst }) =>
    Effect.gen(function* () {
      const nativeThreadId = "closing-thread";
      const params = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CodexAdapterV2.CODEX_THREAD_CONFIG,
      };
      const closed: CodexReplay.CodexAppServerReplayEntry = {
        type: "emit_inbound",
        label: "thread closed",
        frame: { method: "thread/closed", params: { threadId: nativeThreadId } },
      };
      const closingError: CodexReplay.CodexAppServerReplayEntry = {
        type: "emit_inbound",
        label: "resume closing error",
        frame: {
          id: 4,
          error: {
            code: -32600,
            message: `thread ${nativeThreadId} is closing; retry thread/resume after the thread is closed`,
          },
        },
      };
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: name,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused-turn",
              prompt: "unused-prompt",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              label: "unsubscribe",
              frame: {
                id: 3,
                method: "thread/unsubscribe",
                params: { threadId: nativeThreadId },
              },
            },
            {
              type: "emit_inbound",
              label: "unsubscribe result",
              frame: { id: 3, result: { status: "unsubscribed" } },
            },
            {
              type: "expect_outbound",
              label: "resume closing thread",
              frame: { id: 4, method: "thread/resume", params },
            },
            ...(closedFirst ? [closed, closingError] : [closingError, closed]),
            {
              type: "expect_outbound",
              label: "retry identical resume",
              frame: { id: 5, method: "thread/resume", params },
            },
            {
              type: "emit_inbound",
              label: "retry result",
              frame: {
                id: 5,
                result: {
                  thread: {
                    id: nativeThreadId,
                    updatedAt: 1782622450,
                    turns: [{ type: "unknown-history-item" }],
                  },
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      assert.equal(resumed.status, "idle");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    "recover",
    "late-interrupt",
    "stalled-interrupt",
    "repeated-interrupt",
    "completion-only",
    "exhaust",
    "stop",
    "stop-continued",
    "stop-starting",
    "started-first",
    "completed-first",
    "new-run",
    "steer",
    "start-fails",
    "keep-changed-tier",
  ] as const)("handles terminal Codex failures when retries %s", (outcome) =>
    Effect.gen(function* () {
      const scenario = `capacity-${outcome}`;
      const nativeThreadId = `native-${scenario}`;
      const nativeTurnId = (attempt: number) => `${nativeThreadId}-${attempt}`;
      const prompt = "Continue the task.";
      // Interleave capacity failures so each kind must keep its own count.
      const isInterrupt = (attempt: number) =>
        outcome === "late-interrupt" ||
        outcome === "stalled-interrupt" ||
        (outcome === "repeated-interrupt" && (attempt === 1 || attempt === 3));
      const turnError = (attempt: number) =>
        isInterrupt(attempt)
          ? {
              message:
                '{"type":"error","status":400,"error":{"message":"no active upstream websocket for response.interrupt","type":"invalid_request_error"}}',
              codexErrorInfo: "other",
            }
          : {
              message: "Selected model is at capacity. Please try a different model.",
              codexErrorInfo: "serverOverloaded",
            };
      const failureEntries = (attempt: number): Array<CodexReplay.CodexAppServerReplayEntry> => [
        ...(isInterrupt(attempt)
          ? [
              {
                type: "emit_inbound" as const,
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId(attempt),
                    item: {
                      type: "userMessage",
                      id: nativeTurnId(attempt),
                      content: [
                        {
                          type: "text",
                          text: attempt === 0 ? prompt : "Change of plan.",
                          text_elements: [],
                        },
                      ],
                    },
                  },
                },
              },
            ]
          : []),
        {
          type: "emit_inbound",
          frame: {
            method: "error",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId(attempt),
              willRetry: false,
              error: turnError(attempt),
            },
          },
        },
        {
          type: "emit_inbound",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: {
                ...makeCodexReplayTurn({ id: nativeTurnId(attempt), status: "failed" }),
                error: turnError(attempt),
              },
            },
          },
        },
      ];
      const entries = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: nativeTurnId(0),
        prompt,
      });
      // A speed picked while the first attempt runs; the retry must not send the old one.
      const changedTier = outcome === "keep-changed-tier" ? "fast" : undefined;
      if (changedTier !== undefined) {
        entries.push(
          {
            type: "expect_outbound",
            label: "thread/settings/update",
            frame: {
              id: 4,
              method: "thread/settings/update",
              params: { threadId: nativeThreadId, serviceTier: changedTier },
            },
          },
          { type: "emit_inbound", frame: { id: 4, result: {} } },
        );
      }
      entries.push(
        ...(outcome === "completion-only" ? failureEntries(0).slice(1) : failureEntries(0)),
      );
      if (outcome === "completion-only") entries.push(...failureEntries(0).slice(1));
      // A live rename between attempts must not be undone by the retry.
      const renamedBeforeRetry = outcome === "started-first";
      if (renamedBeforeRetry) {
        entries.push(
          {
            type: "expect_outbound",
            frame: {
              id: 4,
              method: "thread/name/set",
              params: { threadId: nativeThreadId, name: "Renamed" },
            },
          },
          { type: "emit_inbound", frame: { id: 4, result: {} } },
        );
      }
      const retries =
        outcome === "exhaust"
          ? 5
          : outcome === "repeated-interrupt"
            ? 3
            : outcome === "stop"
              ? 0
              : 1;
      const steeredText = "Use the smaller change.";
      for (let attempt = 1; attempt <= retries; attempt++) {
        const startId = 3 + attempt + (renamedBeforeRetry || changedTier !== undefined ? 1 : 0);
        const start = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: nativeTurnId(attempt),
          prompt,
        }).slice(-3);
        if (outcome === "stalled-interrupt") {
          start[1] = {
            type: "emit_inbound",
            label: "turn/start",
            frame: {
              id: 3,
              result: {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId(attempt), status: "inProgress" }),
                  startedAt: null,
                },
              },
            },
          };
          const started = start[2];
          if (started?.type === "emit_inbound") start[2] = { ...started, afterMs: 10 * 60_000 };
        }
        if (
          outcome === "started-first" ||
          outcome === "stop-starting" ||
          outcome === "completed-first" ||
          outcome === "new-run"
        ) {
          start.splice(1, 0, ...start.splice(2, 1));
        }
        for (const entry of start) {
          if (entry.type === "expect_outbound") {
            entries.push({
              ...entry,
              frame: {
                id: startId,
                method: "turn/start",
                params: {
                  threadId: nativeThreadId,
                  input: [],
                  cwd: "/workspace",
                  model: "gpt-5.4",
                  approvalPolicy: "never",
                  approvalsReviewer: "user",
                  sandboxPolicy: { type: "dangerFullAccess" },
                  summary: "auto",
                  collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
                  ...(changedTier === undefined ? {} : { serviceTier: changedTier }),
                },
              },
            });
          } else if (entry.type === "emit_inbound" && entry.label === "turn/start") {
            if (outcome === "completed-first" || outcome === "new-run")
              entries.push({
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId(attempt), status: "completed" }),
                  },
                },
              });
            if (outcome === "new-run") {
              entries.push(
                ...codexReplayPreamble({
                  nativeThreadId,
                  nativeTurnId: nativeTurnId(2),
                  prompt: "Next task.",
                })
                  .slice(-3)
                  .map((next, index) => (index < 2 ? withReplayRequestId(next, 5) : next)),
                ...failureEntries(2),
              );
            }
            entries.push(
              outcome === "start-fails"
                ? {
                    type: "emit_inbound",
                    frame: {
                      id: startId,
                      error: { code: -32603, message: "Start failed" },
                    },
                  }
                : withReplayRequestId(entry, startId),
            );
          } else if (outcome !== "start-fails") {
            entries.push(
              outcome === "stop-starting" && entry.type === "emit_inbound"
                ? { ...entry, afterMs: 1_000 }
                : entry,
            );
            if (outcome === "stop-starting") {
              entries.push(
                {
                  type: "expect_outbound",
                  frame: {
                    id: 5,
                    method: "turn/interrupt",
                    params: { threadId: nativeThreadId, turnId: nativeTurnId(attempt) },
                  },
                },
                { type: "emit_inbound", frame: { id: 5, result: {} } },
              );
            }
          }
        }
        if (outcome === "exhaust" || outcome === "repeated-interrupt")
          entries.push(...failureEntries(attempt));
        if (
          outcome === "recover" ||
          outcome === "late-interrupt" ||
          outcome === "keep-changed-tier" ||
          outcome === "completion-only" ||
          outcome === "started-first" ||
          outcome === "stop-starting"
        ) {
          entries.push({
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({
                  id: nativeTurnId(attempt),
                  status: outcome === "stop-starting" ? "interrupted" : "completed",
                }),
              },
            },
          });
        }
        if (
          outcome === "stop-continued" ||
          outcome === "stalled-interrupt" ||
          outcome === "steer"
        ) {
          const steering = outcome === "steer";
          entries.push(
            {
              type: "expect_outbound",
              frame: {
                id: 5,
                method: steering ? "turn/steer" : "turn/interrupt",
                params: steering
                  ? {
                      threadId: nativeThreadId,
                      expectedTurnId: nativeTurnId(attempt),
                      input: [{ type: "text", text: steeredText }],
                    }
                  : { threadId: nativeThreadId, turnId: nativeTurnId(attempt) },
              },
            },
            {
              type: "emit_inbound",
              frame: { id: 5, result: steering ? { turnId: nativeTurnId(attempt) } : {} },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({
                    id: nativeTurnId(attempt),
                    status: steering ? "completed" : "interrupted",
                  }),
                },
              },
            },
          );
        }
      }
      const milestones = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const starts: Array<unknown> = [];
      const retryStarted = yield* Deferred.make<void>();
      const interrupts: Array<unknown> = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario, entries }),
        (event) =>
          event.type === "turn.terminal" ||
          (event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running")
            ? Queue.offer(milestones, event)
            : Effect.void,
        (method, params) =>
          Effect.gen(function* () {
            if (method === "turn/interrupt") interrupts.push(params);
            if (method === "turn/start") {
              starts.push(params);
              if (starts.length === 2) yield* Deferred.succeed(retryStarted, undefined);
            }
          }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make(scenario),
        text: prompt,
      });
      yield* harness.runtime.startTurn(turnInput);
      if (changedTier !== undefined) {
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId(0),
          ),
        );
        yield* (
          harness.runtime.applyModelSelection?.({
            providerThread: harness.providerThread,
            modelSelection: {
              ...CODEX_TEST_MODEL_SELECTION,
              options: [{ id: "serviceTier", value: changedTier }],
            },
          }) ?? Effect.void
        );
      }
      for (let attempt = 1; attempt <= Math.max(retries, 1); attempt++) {
        const milestone = yield* Queue.take(milestones);
        assert.equal(milestone.type, "turn_item.updated");
        if (milestone.type !== "turn_item.updated" || milestone.turnItem.type !== "error") return;
        const providerTurnId = milestone.turnItem.providerTurnId;
        assert.isNotNull(providerTurnId);
        if (providerTurnId === null) return;
        const retryAttempt =
          outcome === "repeated-interrupt" && attempt > 1 ? attempt - 1 : attempt;
        const retryDelayMs = Math.min(2_000 * 2 ** (retryAttempt - 1), 30_000);
        assert.deepEqual(milestone.turnItem.retry, {
          attempt: retryAttempt,
          maxAttempts: isInterrupt(attempt - 1) ? 2 : 5,
          retryDelayMs,
        });
        assert.isEmpty(harness.terminalEvents());
        if (outcome === "stop") {
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          });
        }
        const steering =
          outcome === "steer"
            ? yield* harness.runtime
                .steerTurn({
                  ...turnInput,
                  providerTurnId,
                  message: { ...turnInput.message, text: steeredText },
                })
                .pipe(Effect.forkScoped)
            : undefined;
        if (renamedBeforeRetry) {
          yield* harness.runtime.applyThreadTitle!({
            providerThread: harness.providerThread,
            title: "Renamed",
          });
        }
        yield* TestClock.adjust(retryDelayMs);
        if (outcome === "stop-starting") {
          yield* Deferred.await(retryStarted);
          const stopping = yield* harness.runtime
            .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(stopping);
        }
        if (steering !== undefined) yield* Fiber.join(steering);
        if (outcome === "stop-continued" || outcome === "stalled-interrupt") {
          yield* harness.until(() =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId(1),
            ),
          );
          if (outcome === "stalled-interrupt") {
            yield* TestClock.adjust(10 * 60_000 - retryDelayMs - 1);
            assert.isEmpty(harness.terminalEvents());
            yield* TestClock.adjust(1);
            assert.equal(harness.terminalEvents()[0]?.status, "failed");
            assert.isEmpty(interrupts);
            yield* TestClock.adjust(retryDelayMs);
            assert.deepEqual(interrupts, [{ threadId: nativeThreadId, turnId: nativeTurnId(1) }]);
          } else {
            yield* harness.runtime.interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId,
            });
          }
        }
      }
      yield* harness.awaitTerminal(1);
      if (outcome === "new-run") {
        assert.equal((yield* Queue.take(milestones)).type, "turn.terminal");
        yield* harness.runtime.startTurn({
          ...turnInput,
          attemptId: RunAttemptId.make("capacity-next-task"),
          message: { ...turnInput.message, text: "Next task." },
        });
        const nextRetry = yield* Queue.take(milestones);
        assert.equal(nextRetry.type, "turn_item.updated");
        if (nextRetry.type !== "turn_item.updated" || nextRetry.turnItem.type !== "error") return;
        assert.equal(nextRetry.turnItem.retry?.attempt, 1);
        return;
      }
      const terminal = harness.terminalEvents()[0];
      assert.equal(
        terminal?.status,
        outcome === "recover" ||
          outcome === "late-interrupt" ||
          outcome === "keep-changed-tier" ||
          outcome === "completion-only" ||
          outcome === "steer" ||
          outcome === "started-first" ||
          outcome === "completed-first"
          ? "completed"
          : outcome === "stop" || outcome === "stop-continued" || outcome === "stop-starting"
            ? "interrupted"
            : "failed",
      );
      assert.lengthOf(starts, 1 + retries);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.lengthOf(
        harness.events.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        ),
        outcome === "start-fails" ? 1 : 1 + retries,
      );
      const retryItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "error"
          ? [event.turnItem]
          : [],
      );
      assert.isTrue(
        ["completed", "failed", "interrupted"].includes(retryItems.at(-1)?.status ?? ""),
      );
      assert.lengthOf(new Set(retryItems.map((item) => item.id)), 1);

      if (outcome === "recover" || outcome === "late-interrupt") {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capacity-retry-" });
        const localTranscript = yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(
            makeCodexReplayTranscript({ scenario, entries }),
          )).replaceAll(yield* encodeStringJson("/workspace"), yield* encodeStringJson(cwd)),
        );
        const driver = yield* CodexReplay.makeReplayDriver(
          withConfigReads(localTranscript, "Capacity retry"),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:capacity-retry");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-capacity-retry"),
            threadId,
            projectId: ProjectId.make("project:capacity-retry"),
            title: "Capacity retry",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const retrying = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "error" &&
                event.payload.retry != null &&
                event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-capacity-retry"),
            threadId,
            messageId: MessageId.make("message:capacity-retry"),
            text: prompt,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* Fiber.join(retrying);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "running",
          );
          const completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(completed);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(projection.runs, 1);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          assert.deepEqual(
            projection.providerTurns.map((turn) => turn.status),
            ["failed", "completed"],
          );
          assert.lengthOf(
            projection.messages.filter((message) => message.role === "user"),
            1,
          );
          assert.isNull((yield* Ref.get(driver.state)).failure);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-capacity-retry", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({ transcript: localTranscript, driver }),
              { runEffectWorker: false },
            ),
          ),
        );
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("reports a thread another Codex client is writing to as in use", () =>
    Effect.gen(function* () {
      const nativeThreadId = "thread-open-elsewhere";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-resume-active-writer",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused-turn",
              prompt: "unused-prompt",
            }).slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
                  model: CODEX_TEST_MODEL_SELECTION.model,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "active writer",
              frame: {
                id: 3,
                error: {
                  code: -32600,
                  message: `thread ${nativeThreadId} already has an active writer`,
                },
              },
            },
          ],
        }),
      );

      const error = yield* Effect.flip(
        harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        }),
      );

      assert.equal(error._tag, "ProviderAdapterThreadInUseError");
      assert.nestedPropertyVal(error, "providerThreadId", harness.providerThread.id);
      assert.include(error.message, "open in another Codex client");
      assert.nestedPropertyVal(
        error,
        "cause.errorMessage",
        `thread ${nativeThreadId} already has an active writer`,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("resolves retryable app-server errors on resumed provider activity", () =>
    Effect.gen(function* () {
      const scenario = "codex-provider-api-retry";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "Open github.com.",
          }),
          {
            type: "emit_inbound",
            label: "error/retry",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Reconnecting... 2/5",
                  additionalDetails: "The response stream disconnected.",
                  codexErrorInfo: {
                    responseStreamDisconnected: { httpStatusCode: 529 },
                  },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "error/retry/waiting-for-network",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Reconnecting... waiting for network",
                  additionalDetails: "Connection failed: error sending request",
                  codexErrorInfo: {
                    responseStreamDisconnected: { httpStatusCode: null },
                  },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "item/started/after-retry",
            frame: {
              method: "item/started",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                startedAtMs: 1782622445000,
                item: {
                  type: "commandExecution",
                  id: "command-after-provider-retry",
                  command: "pwd",
                  cwd: "/workspace",
                  processId: "42",
                  source: "unifiedExecStartup",
                  status: "inProgress",
                  commandActions: [{ type: "unknown", command: "pwd" }],
                  aggregatedOutput: null,
                  exitCode: null,
                  durationMs: null,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "item/completed/after-retry",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                completedAtMs: 1782622445010,
                item: {
                  type: "commandExecution",
                  id: "command-after-provider-retry",
                  command: "pwd",
                  cwd: "/workspace",
                  processId: "42",
                  source: "unifiedExecStartup",
                  status: "completed",
                  commandActions: [{ type: "unknown", command: "pwd" }],
                  aggregatedOutput: "/workspace\n",
                  exitCode: 0,
                  durationMs: 10,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-provider-api-retry"),
          text: "Open github.com.",
        }),
      );
      yield* harness.awaitTerminal(1);

      const retryItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "error" &&
        event.turnItem.retry !== undefined
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(retryItems, 3);
      assert.equal(retryItems[0]?.status, "running");
      assert.equal(retryItems[0]?.failure.code, "responseStreamDisconnected");
      assert.deepEqual(retryItems[0]?.retry, {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: null,
      });
      assert.deepEqual(retryItems[1]?.retry, {
        attempt: 3,
        maxAttempts: null,
        retryDelayMs: null,
      });
      assert.equal(retryItems[2]?.id, retryItems[0]?.id);
      assert.equal(retryItems[2]?.status, "completed");
      assert.equal(retryItems[2]?.title, "Provider recovered");

      const recoveredIndex = harness.events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "completed",
      );
      const resumedCommandIndex = harness.events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.input === "pwd",
      );
      const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
      assert.isAtLeast(recoveredIndex, 0);
      assert.isAbove(resumedCommandIndex, recoveredIndex);
      assert.isAbove(terminalIndex, resumedCommandIndex);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["retry", "failure"] as const)(
    "orders a later provider %s after progress from the same turn",
    (tail) =>
      Effect.gen(function* () {
        const scenario = `codex-provider-later-${tail}`;
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const retryNotice = (message: string) => ({
          type: "emit_inbound" as const,
          label: `error/retry/${message}`,
          frame: {
            method: "error",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              willRetry: true,
              error: {
                message,
                additionalDetails: "The response stream disconnected.",
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 529 } },
              },
            },
          },
        });
        const commandItem = (status: "inProgress" | "completed") => ({
          type: "commandExecution",
          id: "command-between-retries",
          command: "pwd",
          cwd: "/workspace",
          processId: "42",
          source: "unifiedExecStartup",
          status,
          commandActions: [{ type: "unknown", command: "pwd" }],
          aggregatedOutput: status === "completed" ? "/workspace\n" : null,
          exitCode: status === "completed" ? 0 : null,
          durationMs: status === "completed" ? 10 : null,
        });
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Run pwd." }),
            retryNotice("Reconnecting... 1/5"),
            {
              type: "emit_inbound",
              label: "item/started",
              frame: {
                method: "item/started",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  startedAtMs: 1782622445000,
                  item: commandItem("inProgress"),
                },
              },
            },
            {
              type: "emit_inbound",
              label: "item/completed",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622445010,
                  item: commandItem("completed"),
                },
              },
            },
            ...(tail === "retry" ? [retryNotice("Reconnecting... 1/5")] : []),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({
                    id: nativeTurnId,
                    status: tail === "retry" ? "completed" : "failed",
                  }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-${scenario}`),
            text: "Run pwd.",
          }),
        );
        yield* harness.awaitTerminal(1);

        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const command = items.find((item) => item.type === "command_execution");
        assert.isDefined(command);
        const terminal = harness.terminalEvents()[0];
        const firstRetry = items.find((item) => item.type === "error");
        const latest =
          tail === "retry"
            ? items.findLast((item) => item.type === "error")
            : terminal?.status === "failed"
              ? { id: terminal.failureItemId, ordinal: terminal.failureItemOrdinal }
              : undefined;
        assert.isAbove(latest?.ordinal ?? 0, command?.ordinal ?? Infinity);
        // Stored positions are per row, so the later notice needs its own row to sort after.
        assert.isDefined(latest?.id);
        assert.notStrictEqual(latest?.id, firstRetry?.id);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("marks a command Auto-review denied as declined with the reviewer's reason", () =>
    Effect.gen(function* () {
      const scenario = "codex-auto-review-denied";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const command = "/bin/bash -lc 'rm -rf /tmp/unknown'";
      const action = { type: "command", source: "unifiedExec", command, cwd: "/workspace" };
      const commandItem = (status: "inProgress" | "declined") => ({
        type: "commandExecution",
        id: "command-denied",
        command,
        cwd: "/workspace",
        processId: null,
        source: "unifiedExecStartup",
        status,
        commandActions: [{ type: "unknown", command }],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
      });
      const frame = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Delete it." }),
          frame("item/started", { startedAtMs: 1782622445000, item: commandItem("inProgress") }),
          frame("item/autoApprovalReview/completed", {
            reviewId: "review-1",
            targetItemId: "command-denied",
            startedAtMs: 1782622445001,
            completedAtMs: 1782622445002,
            decisionSource: "agent",
            action,
            review: {
              status: "denied",
              riskLevel: "high",
              userAuthorization: "low",
              rationale: "Deletes a directory of unknown contents.",
            },
          }),
          frame("item/completed", { completedAtMs: 1782622445003, item: commandItem("declined") }),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "Delete it.",
        }),
      );
      yield* harness.awaitTerminal(1);

      const declined = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      assert.isTrue(declined?.type === "turn_item.updated");
      if (declined?.type !== "turn_item.updated") return;
      assert.strictEqual(declined.turnItem.status, "cancelled");
      assert.strictEqual(declined.turnItem.toolNonExecutionKind, "declined");
      assert.strictEqual(
        declined.turnItem.type === "command_execution" ? declined.turnItem.output : undefined,
        "Auto-review denied this command: Deletes a directory of unknown contents.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("marks a file change Auto-review denied as declined", () =>
    Effect.gen(function* () {
      const scenario = "codex-auto-review-denied-patch";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const patchItem = (status: "inProgress" | "declined") => ({
        type: "fileChange",
        id: "patch-denied",
        status,
        changes: [
          {
            path: "/workspace/.env",
            kind: { type: "update", move_path: null },
            diff: "-A=1\n+A=2\n",
          },
        ],
      });
      const frame = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Edit it." }),
          frame("item/started", { startedAtMs: 1782622445000, item: patchItem("inProgress") }),
          frame("item/autoApprovalReview/completed", {
            reviewId: "review-1",
            targetItemId: "patch-denied",
            startedAtMs: 1782622445001,
            completedAtMs: 1782622445002,
            decisionSource: "agent",
            action: { type: "applyPatch", cwd: "/workspace", files: ["/workspace/.env"] },
            review: {
              status: "denied",
              riskLevel: "high",
              userAuthorization: "low",
              rationale: "Edits a secrets file.",
            },
          }),
          frame("item/completed", { completedAtMs: 1782622445003, item: patchItem("declined") }),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "Edit it.",
        }),
      );
      yield* harness.awaitTerminal(1);

      const declined = harness.events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "file_change",
      );
      assert.isTrue(declined?.type === "turn_item.updated");
      if (declined?.type !== "turn_item.updated") return;
      assert.strictEqual(declined.turnItem.status, "cancelled");
      assert.strictEqual(declined.turnItem.toolNonExecutionKind, "declined");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const exhaustedAllowance = {
    limitId: "codex",
    primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
  };
  const allowanceResetAt = "2033-05-19T07:20:00.000Z";
  it.effect.each([
    { name: "account-unavailable", account: null, expectedClass: "provider_error" },
    {
      name: "expired-snapshot",
      account: null,
      snapshot: {
        ...exhaustedAllowance,
        primary: { ...exhaustedAllowance.primary, resetsAt: 300 },
      },
      expectedClass: "provider_error",
    },
    {
      name: "exhausted-account",
      account: exhaustedAllowance,
      expectedClass: "usage_limit",
      resetAt: allowanceResetAt,
    },
    {
      name: "quota-message",
      details: "You’ve hit your usage limit. Try again at Nov 11th, 2033 3:37 PM.",
      expectedClass: "usage_limit",
      resetAt: DateTime.formatIso(
        DateTime.makeZonedUnsafe(
          { year: 2033, month: 11, day: 11, hour: 15, minute: 38 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      ),
    },
    {
      name: "retry-exhaustion",
      account: null,
      code: "responseTooManyFailedAttempts",
      expectedClass: "usage_limit",
    },
  ] as const)("stops a stalled 429 retry ($name)", (testCase) =>
    Effect.gen(function* () {
      const scenario = `codex-provider-retry-stall-${testCase.name}`;
      const code = "code" in testCase ? testCase.code : "responseStreamDisconnected";
      const details =
        "details" in testCase
          ? testCase.details
          : "exceeded retry limit, last status: 429 Too Many Requests";
      const readsAccount = "account" in testCase;
      const interruptId = readsAccount ? 5 : 4;
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const retryNotice = (attempt: number) => ({
        type: "emit_inbound" as const,
        label: `error/retry-${attempt}`,
        frame: {
          method: "error",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            willRetry: true,
            error: {
              message: `Reconnecting... ${attempt}/5`,
              additionalDetails: details,
              codexErrorInfo: { [code]: { httpStatusCode: 429 } },
            },
          },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          retryNotice(1),
          ...("snapshot" in testCase
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/updated",
                  frame: {
                    method: "account/rateLimits/updated",
                    params: { rateLimits: testCase.snapshot },
                  },
                },
              ]
            : []),
          // A later notice in the same retry window must not push the deadline back.
          { ...retryNotice(2), afterMs: 5 * 60 * 1000 },
          ...(readsAccount
            ? [
                {
                  type: "expect_outbound" as const,
                  label: "account/rateLimits/read",
                  frame: { id: 4, method: "account/rateLimits/read", params: null },
                },
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: testCase.account
                    ? { id: 4, result: { rateLimits: testCase.account } }
                    : { id: 4, error: { code: -32600, message: "Not signed in." } },
                },
              ]
            : []),
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: interruptId,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: interruptId, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      const retryShown = yield* Deferred.make<void>();
      const interruptSent = yield* Deferred.make<void>();
      const accountRead = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
        (method) => {
          if (method === "turn/interrupt") return Deferred.succeed(interruptSent, undefined);
          if (method === "account/rateLimits/read") return Deferred.succeed(accountRead, undefined);
          return Effect.void;
        },
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "Continue.",
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
        }),
      );
      yield* Deferred.await(retryShown);
      yield* TestClock.adjust("9 minutes");
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust("1 minute");
      yield* harness.firstTerminal;
      yield* Deferred.await(interruptSent);
      assert.equal(yield* Deferred.isDone(accountRead), readsAccount);
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(
        terminal.failure.resetAt ?? null,
        "resetAt" in testCase ? testCase.resetAt : null,
      );
      assert.equal(terminal.failure.class, testCase.expectedClass);
      assert.equal(terminal.failure.retryable, false);
      assert.equal(terminal.failure.code, code);
      assert.equal(
        terminal.failure.message,
        testCase.expectedClass === "usage_limit"
          ? details
          : `The provider rate-limited the request and the retry timed out.\n${details}`,
      );
      assert.equal(terminal.retry?.attempt, 2);
      assert.equal(terminal.threadDisposition, "reusable");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "retains Codex reasoning parts when the turn is %s",
    (terminalStatus) =>
      Effect.gen(function* () {
        const scenario = `codex-reasoning-${terminalStatus}`;
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const prompt = "Explain the check.";
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            ...[
              {
                method: "item/reasoning/summaryTextDelta",
                params: { itemId: "thought", summaryIndex: 0, delta: "Summary " },
              },
              {
                method: "item/reasoning/summaryTextDelta",
                params: { itemId: "thought", summaryIndex: 0, delta: "one" },
              },
              {
                method: "item/reasoning/summaryTextDelta",
                params: { itemId: "thought", summaryIndex: 1, delta: "Summary two" },
              },
              {
                method: "item/reasoning/textDelta",
                params: { itemId: "thought", contentIndex: 0, delta: "Raw trace" },
              },
              {
                method: "item/completed",
                params: {
                  item: {
                    type: "commandExecution",
                    id: "after-thought",
                    command: "pwd",
                    cwd: "/workspace",
                    processId: "42",
                    source: "unifiedExecStartup",
                    status: "completed",
                    commandActions: [{ type: "unknown", command: "pwd" }],
                    aggregatedOutput: "/workspace",
                    exitCode: 0,
                    durationMs: 1,
                  },
                },
              },
              ...(terminalStatus === "completed"
                ? [
                    {
                      method: "item/completed",
                      params: {
                        item: {
                          type: "reasoning",
                          id: "thought",
                          summary: ["Final summary one", "Summary two"],
                          content: ["Raw trace"],
                        },
                      },
                    },
                    {
                      method: "item/completed",
                      params: {
                        item: {
                          type: "reasoning",
                          id: "completion-only",
                          summary: ["Completion without deltas"],
                          content: [],
                        },
                      },
                    },
                    {
                      method: "item/reasoning/textDelta",
                      params: {
                        itemId: "delta-only",
                        contentIndex: 0,
                        delta: "Retained when completion omits content",
                      },
                    },
                    {
                      method: "item/completed",
                      params: {
                        item: { type: "reasoning", id: "delta-only", summary: [], content: [] },
                      },
                    },
                  ]
                : []),
            ].map((event, index) => ({
              type: "emit_inbound" as const,
              label: `reasoning-${index}`,
              frame: {
                method: event.method,
                params: { threadId: nativeThreadId, turnId: nativeTurnId, ...event.params },
              },
            })),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: terminalStatus }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-${scenario}`),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "reasoning"
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        assert.deepEqual(
          [...latest.values()].map((item) => item.text),
          terminalStatus === "completed"
            ? [
                "Final summary one",
                "Summary two",
                "Raw trace",
                "Completion without deltas",
                "Retained when completion omits content",
              ]
            : ["Summary one", "Summary two", "Raw trace"],
        );
        assert.isTrue([...latest.values()].every((item) => item.status === terminalStatus));
        assert.isTrue([...latest.values()].every((item) => item.streaming === false));
        assert.isTrue(
          [...latest.values()].every((item) => item.runId !== null && item.providerTurnId !== null),
        );
        assert.equal(new Set([...latest.values()].map((item) => item.ordinal)).size, latest.size);
        const command = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.isDefined(command);
        if (command?.type === "turn_item.updated") {
          assert.isTrue(
            [...latest.values()]
              .slice(0, 3)
              .every((item) => item.ordinal < command.turnItem.ordinal),
          );
        }
        assert.deepEqual(assistantMessages(harness.events), []);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  const finalAnswerTranscript = (
    scenario: string,
    answers: ReadonlyArray<{
      readonly id: string;
      readonly text: string;
      readonly phase?: "commentary" | "partial_answer" | "final_answer" | null;
      readonly omitPhase?: boolean;
      readonly streamed?: boolean;
      readonly completionDelayMs?: number;
      // "silent": the reply just stops, with no retry notice and no completed item.
      readonly retry?: "notice" | "silent";
    }>,
    status: "completed" | "failed" | "interrupted" = "completed",
  ) => {
    const nativeThreadId = `native-${scenario}-thread`;
    const nativeTurnId = `native-${scenario}-turn`;
    const prompt = "Reply with the requested recovery marker.";
    return makeCodexReplayTranscript({
      scenario,
      entries: [
        ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
        ...answers.flatMap(
          (answer, index): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => {
            const phase = answer.omitPhase
              ? {}
              : { phase: answer.phase === undefined ? ("final_answer" as const) : answer.phase };
            const completed: CodexReplay.CodexAppServerReplayEntry = {
              type: "emit_inbound",
              label: `item/completed/${answer.id}`,
              ...(answer.completionDelayMs === undefined
                ? {}
                : { afterMs: answer.completionDelayMs }),
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "agentMessage",
                    id: answer.id,
                    text: answer.text,
                    ...phase,
                    memoryCitation: null,
                  },
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622441000 + index,
                },
              },
            };
            if (!answer.streamed) {
              return [completed];
            }
            const streaming: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> = [
              {
                type: "emit_inbound",
                label: `item/started/${answer.id}`,
                frame: {
                  method: "item/started",
                  params: {
                    item: {
                      type: "agentMessage",
                      id: answer.id,
                      text: "",
                      ...phase,
                      memoryCitation: null,
                    },
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    startedAtMs: 1782622440500 + index,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: `item/agentMessage/delta/${answer.id}`,
                frame: {
                  method: "item/agentMessage/delta",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    itemId: answer.id,
                    delta: answer.text,
                  },
                },
              },
            ];
            if (answer.retry === "silent") return streaming;
            return [
              ...streaming,
              answer.retry === "notice"
                ? {
                    type: "emit_inbound",
                    label: `error/retry/${answer.id}`,
                    frame: {
                      method: "error",
                      params: {
                        threadId: nativeThreadId,
                        turnId: nativeTurnId,
                        willRetry: true,
                        error: {
                          message: "Reconnecting... waiting for network",
                          additionalDetails: "Upstream rate limit exceeded",
                          codexErrorInfo: {
                            responseStreamDisconnected: { httpStatusCode: 429 },
                          },
                        },
                      },
                    },
                  }
                : completed,
            ];
          },
        ),
        {
          type: "emit_inbound",
          label: "turn/completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status }),
            },
          },
        },
      ],
    });
  };

  const incompleteDrafts = [
    "First incomplete reply",
    "Second incomplete reply",
    "Third incomplete reply",
  ];
  it.effect.each<{
    readonly name: string;
    readonly drafts: ReadonlyArray<string>;
    readonly retry: "notice" | "silent";
    readonly completed?: { readonly id: string; readonly text: string };
    readonly status?: "completed" | "failed" | "interrupted";
    readonly kept: ReadonlyArray<string>;
  }>([
    ...["final", "draft-1", "draft-3"].flatMap((id) =>
      (["notice", "silent"] as const).map((retry) => ({
        name: `${retry} retries, ${id} completes`,
        drafts: incompleteDrafts,
        retry,
        completed: { id, text: "The completed reply" },
        kept: ["The completed reply"],
      })),
    ),
    {
      name: "silent retries, turn failed",
      drafts: incompleteDrafts,
      retry: "silent",
      status: "failed",
      kept: ["Third incomplete reply"],
    },
    {
      name: "retry streams only whitespace, turn interrupted",
      drafts: ["First incomplete reply", "\n"],
      retry: "silent",
      status: "interrupted",
      kept: ["First incomplete reply"],
    },
    {
      name: "retry completes empty, turn interrupted",
      drafts: ["First incomplete reply"],
      retry: "silent",
      completed: { id: "draft-2", text: "" },
      status: "interrupted",
      kept: ["First incomplete reply"],
    },
  ])(
    "persists only the latest reply attempt after stream retries ($name)",
    ({ drafts, retry, completed, status = "completed", kept }) =>
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript(
          "codex-retried-final-answer",
          [
            { id: "commentary", text: "Checking the sources", phase: "commentary" },
            ...drafts.map((text, index) => ({
              id: `draft-${index + 1}`,
              text,
              streamed: true,
              retry,
            })),
            ...(completed === undefined ? [] : [completed]),
          ],
          status,
        );
        const afterFirstDraft =
          retry === "notice"
            ? "error/retry/draft-1"
            : drafts.length > 1
              ? "item/started/draft-2"
              : `item/completed/${completed?.id}`;
        const ready = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          undefined,
          undefined,
          undefined,
          (entry) =>
            entry.label === afterFirstDraft
              ? Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-retried-final-answer"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* Deferred.await(ready);
        yield* TestClock.adjust("50 millis");
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.nativeItemRef?.nativeId === "draft-1" &&
              event.turnItem.streaming,
          ),
        );
        yield* Deferred.succeed(release, undefined);
        yield* harness.awaitTerminal(1);
        assert.deepEqual(
          assistantMessages(harness.events)
            .map((event) => event.message.text)
            .filter((text) => text !== ""),
          ["Checking the sources", ...kept],
        );
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        assert.deepEqual(
          [...latest.values()].filter((item) => item.text).map((item) => item.text),
          ["Checking the sources", ...kept],
        );
        assert.isTrue([...latest.values()].every((item) => !item.streaming));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  // A resume that moves a thread to another model sends no thread/settings/updated.
  it.effect("records the model Codex resumed the thread on over an older settings update", () =>
    Effect.gen(function* () {
      const nativeThreadId = "model-switch-thread";
      const nativeTurnId = "model-switch-turn";
      const prompt = "Say hi.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const turnStart = preamble.findIndex(
        (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
      );
      const threadStarted = preamble[turnStart - 1];
      const turnEntries = preamble
        .slice(turnStart)
        .map((entry) =>
          entry.type !== "runtime_exit" && Predicate.isObject(entry.frame) && entry.frame.id === 3
            ? { ...entry, frame: { ...entry.frame, id: 4 } }
            : entry,
        );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "model-switch-label",
          entries: [
            ...preamble.slice(0, turnStart),
            {
              type: "emit_inbound",
              frame: {
                method: "thread/settings/updated",
                params: {
                  threadId: nativeThreadId,
                  threadSettings: {
                    model: "gpt-6-luna",
                    effort: "medium",
                    serviceTier: null,
                    modelProvider: "openai",
                    cwd: "/workspace",
                    approvalPolicy: "never",
                    approvalsReviewer: "user",
                    collaborationMode: { mode: "default", settings: { model: "gpt-6-luna" } },
                    sandboxPolicy: { type: "dangerFullAccess" },
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  cwd: "/workspace",
                  model: "gpt-5.4",
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/resume",
              frame: {
                id: 3,
                result:
                  threadStarted?.type === "emit_inbound" && Predicate.isObject(threadStarted.frame)
                    ? threadStarted.frame.result
                    : undefined,
              },
            },
            ...turnEntries,
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("model-switch-attempt"),
          text: prompt,
        }),
      );
      yield* harness.firstTerminal;
      const completed = harness.events.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.model : null,
        CODEX_TEST_MODEL_SELECTION.model,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("streams and keeps every Codex reply that has no message phase", () =>
    Effect.gen(function* () {
      const ids = ["a", "b", "c"];
      const transcript = finalAnswerTranscript("codex-phaseless-replies", [
        { id: "a", text: "Checking the files", omitPhase: true, streamed: true },
        { id: "b", text: "Here is the long answer", omitPhase: true, streamed: true },
        { id: "c", text: "Checking the files", omitPhase: true },
      ]);
      const gates = yield* Effect.forEach(ids.slice(0, 2), (id) =>
        Effect.gen(function* () {
          return {
            id,
            ready: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
        }),
      );
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        (entry) => {
          const gate = gates.find((gate) => entry.label === `item/completed/${gate.id}`);
          return gate === undefined
            ? Effect.void
            : Deferred.succeed(gate.ready, undefined).pipe(
                Effect.andThen(Deferred.await(gate.release)),
              );
        },
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-phaseless-replies"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      for (const gate of gates) {
        yield* Deferred.await(gate.ready);
        yield* TestClock.adjust("50 millis");
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate.release, undefined);
      }
      yield* harness.awaitTerminal(1);
      const streamedIds = new Set(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.streaming
            ? [event.turnItem.nativeItemRef?.nativeId]
            : [],
        ),
      );
      assert.deepEqual(
        {
          streamed: [...streamedIds].toSorted(),
          messages: assistantMessages(harness.events).map((event) => event.message.text),
        },
        {
          streamed: ["a", "b"],
          messages: ["Checking the files", "Here is the long answer", "Checking the files"],
        },
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([false, true])(
    "preserves a final answer that repeats a preceding partial answer (streamed: %s)",
    (streamed) =>
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-partial-then-final", [
          {
            id: "status",
            text: "Checking the files",
            phase: "commentary",
            streamed,
          },
          {
            id: "partial",
            text: "CODEX_RECOVERY_OK",
            phase: "partial_answer",
            streamed,
          },
          {
            id: "final",
            text: "CODEX_RECOVERY_OK",
            phase: "final_answer",
            streamed,
          },
        ]);
        const gates = yield* Effect.forEach(["status", "partial", "final"], (id) =>
          Effect.gen(function* () {
            return {
              id,
              ready: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
          }),
        );
        const harness = yield* makeCodexReplayHarness(
          transcript,
          undefined,
          undefined,
          undefined,
          (entry) => {
            const gate = streamed
              ? gates.find((gate) => entry.label === `item/completed/${gate.id}`)
              : undefined;
            return gate === undefined
              ? Effect.void
              : Deferred.succeed(gate.ready, undefined).pipe(
                  Effect.andThen(Deferred.await(gate.release)),
                );
          },
        );
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-partial-then-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        if (streamed) {
          for (const gate of gates) {
            yield* Deferred.await(gate.ready);
            yield* TestClock.adjust("50 millis");
            yield* harness.until(() =>
              harness.events.some(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "assistant_message" &&
                  event.turnItem.nativeItemRef?.nativeId === gate.id &&
                  event.turnItem.streaming,
              ),
            );
            yield* Deferred.succeed(gate.release, undefined);
          }
        }
        yield* harness.awaitTerminal(1);
        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["Checking the files", "CODEX_RECOVERY_OK", "CODEX_RECOVERY_OK"],
        );
        const updates = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem]
            : [],
        );
        for (const [text, phase] of [
          ["Checking the files", "commentary"],
          ["CODEX_RECOVERY_OK", "partial_answer"],
          ["CODEX_RECOVERY_OK", "final_answer"],
        ]) {
          const matching = updates.filter((item) => item.text === text && item.phase === phase);
          assert.isTrue(matching.some((item) => !item.streaming));
          if (streamed) assert.isTrue(matching.some((item) => item.streaming));
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  // regression: a repeated final answer stays hidden, so it must not drop a partial answer.
  // "open" streams the repeat without completing it; a later completed-only entry ends it.
  const repeat = (id: string, mode: "completed" | "streamed" | "open") => ({
    id,
    text: "CODEX_RECOVERY_OK",
    streamed: mode !== "completed",
    ...(mode === "open" ? { retry: "silent" as const } : {}),
  });
  it.effect.each([
    { name: "completed only", repeats: [repeat("final-c", "completed")] },
    { name: "streamed", repeats: [repeat("final-c", "streamed")] },
    // regression: a hidden repeat must not become the reply a later hidden repeat falls back to.
    {
      name: "two streamed at once",
      repeats: [
        repeat("final-c", "open"),
        repeat("final-d", "open"),
        repeat("final-c", "completed"),
        repeat("final-d", "completed"),
      ],
    },
    // regression: a later final answer that completes empty is hidden like a repeat.
    {
      name: "streamed, then completed empty",
      repeats: [repeat("final-c", "open"), { ...repeat("final-c", "completed"), text: "" }],
    },
  ])(
    "keeps a partial answer when hidden repeats of the final answer complete ($name)",
    ({ repeats }) =>
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-partial-after-final", [
          { id: "final-a", text: "CODEX_RECOVERY_OK" },
          {
            id: "partial-b",
            text: "Still checking",
            phase: "partial_answer",
            streamed: true,
            retry: "silent",
          },
          ...repeats,
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-partial-after-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* harness.awaitTerminal(1);
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [[event.turnItem.nativeItemRef?.nativeId, event.turnItem] as const]
              : [],
          ),
        );
        assert.equal(latest.get("partial-b")?.text, "Still checking");
        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK", "Still checking"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([false, true])("marks a reply cut off by Stop interrupted (image: %s)", (image) =>
    Effect.gen(function* () {
      const scenario = "codex-stopped-reply";
      const base = finalAnswerTranscript(scenario, [
        { id: "status", text: "Checking the files", phase: "commentary", streamed: true },
        { id: "probe-reply", text: "Partial reply", streamed: true },
      ]);
      const [threadId, turnId] = [`native-${scenario}-thread`, `native-${scenario}-turn`];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...base.entries.slice(0, -2),
            ...(image
              ? [
                  {
                    type: "emit_inbound" as const,
                    frame: {
                      method: "item/completed",
                      params: {
                        threadId,
                        turnId,
                        item: {
                          type: "imageGeneration",
                          id: "image",
                          status: "completed",
                          result: "aW1n",
                          savedPath: "/tmp/a.png",
                        },
                      },
                    },
                  },
                ]
              : []),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId,
                  turn: makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-stopped-reply"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* harness.awaitTerminal(1);
      const finalState = (id: string) => {
        const item = harness.events
          .flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [event.turnItem]
              : [],
          )
          .findLast((turnItem) => turnItem.nativeItemRef?.nativeId === id);
        const node = harness.events
          .flatMap((event) => (event.type === "node.updated" ? [event.node] : []))
          .findLast((candidate) => candidate.nativeItemRef?.nativeId === id);
        return [item?.text, item?.streaming, item?.status, node?.status];
      };
      assert.deepEqual(finalState("status"), [
        "Checking the files",
        false,
        "completed",
        "completed",
      ]);
      assert.deepEqual(finalState("probe-reply"), [
        image ? "Partial reply\n\n![](</tmp/a.png>)" : "Partial reply",
        false,
        "interrupted",
        "interrupted",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("keeps an unfinished image cancelled after its thread closes", () =>
    Effect.gen(function* () {
      const scenario = "codex-orphaned-image";
      const [threadId, turnId] = [`native-${scenario}-thread`, `native-${scenario}-turn`];
      const base = finalAnswerTranscript(scenario, []);
      const item = (method: "item/started" | "item/completed", item: object, afterMs?: number) => ({
        type: "emit_inbound" as const,
        ...(afterMs === undefined ? {} : { afterMs }),
        frame: {
          method,
          params: {
            threadId,
            turnId,
            item,
            ...(method === "item/started" ? { startedAtMs: 1 } : { completedAtMs: 2 }),
          },
        },
      });
      const image = (id: string, status: "inProgress" | "completed") => ({
        type: "imageGeneration",
        id,
        revisedPrompt: "A friendly green tree",
        transparentBackground: true,
        status,
        result: "",
        ...(status === "completed" ? { savedPath: `/tmp/${id}.png` } : {}),
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...base.entries.slice(0, -1),
            item("item/started", image("finished", "inProgress")),
            item("item/completed", image("finished", "completed")),
            item("item/started", image("unfinished", "inProgress")),
            // Retains the settled turn, so the late completion below still finds it.
            item("item/started", {
              type: "dynamicToolCall",
              id: "persistent-monitor",
              namespace: "grok",
              tool: "monitor",
              status: "inProgress",
              arguments: { persistent: true, command: "tail -f" },
            }),
            ...base.entries.slice(-1),
            {
              type: "emit_inbound",
              label: "thread closed",
              afterMs: 1_000,
              frame: { method: "thread/closed", params: { threadId } },
            },
            item("item/completed", image("unfinished", "completed"), 1_000),
          ],
        }),
      );
      const statuses = () => [
        ...new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "image_gen.imagegen"
              ? [[event.turnItem.id, event.turnItem.status] as const]
              : [],
          ),
        ).values(),
      ];
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-orphaned-image"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* harness.firstTerminal;
      assert.deepEqual(statuses(), ["completed", "running"]);
      yield* TestClock.adjust("1 second");
      yield* harness.until(() =>
        harness.events.some((event) => event.type === "background_work.updated" && !event.pending),
      );
      assert.deepEqual(statuses(), ["completed", "cancelled"]);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(statuses(), ["completed", "cancelled"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    {
      name: "a text reply gains each saved image once",
      reply: "Done.",
      images: [
        { savedPath: "/tmp/a.png" },
        { savedPath: "/tmp/a.png" },
        { savedPath: "/tmp/failed.png", status: "failed" },
        {
          savedPath: "/tmp/limited.png",
          failure: { type: "usageLimitExceeded", limitId: "image-generation" },
        },
        { savedPath: null },
      ],
      expected: "Done.\n\n![](</tmp/a.png>)",
    },
    {
      name: "an image-only result becomes the reply",
      reply: null,
      images: [{ savedPath: "/tmp/a.png" }],
      expected: "![](</tmp/a.png>)",
    },
  ])("projects generated images: $name", ({ reply, images, expected }) =>
    Effect.gen(function* () {
      const scenario = "codex-generated-images";
      const result = "aW1hZ2UtYnl0ZXMtbXVzdC1uZXZlci1yZWFjaC1jbGllbnRz";
      const base = finalAnswerTranscript(
        scenario,
        reply === null ? [] : [{ id: "answer", text: reply }],
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...base.entries.slice(0, -1),
            ...images.map((image, index) => ({
              type: "emit_inbound" as const,
              frame: {
                method: "item/completed",
                params: {
                  threadId: `native-${scenario}-thread`,
                  turnId: `native-${scenario}-turn`,
                  item: {
                    type: "imageGeneration",
                    id: `image-${index}`,
                    status: "completed",
                    result,
                    revisedPrompt: "A tree shaped like T3",
                    transparentBackground: true,
                    ...image,
                  },
                },
              },
            })),
            ...base.entries.slice(-1),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-generated-images"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* harness.firstTerminal;

      const imageItems = harness.events
        .flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []))
        .filter((item) => item.type === "dynamic_tool" && item.toolName === "image_gen.imagegen");
      const latestItems = new Map(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [[event.turnItem.id, event.turnItem] as const] : [],
        ),
      );
      assert.strictEqual(
        [...latestItems.values()].filter((item) => item.type === "dynamic_tool").length,
        images.length,
      );
      assert.strictEqual(imageItems.length, images.length);
      assert.deepEqual(
        imageItems.map((item) => item.status),
        images.map((image) =>
          ("status" in image && image.status === "failed") || "failure" in image
            ? "failed"
            : "completed",
        ),
      );
      for (const [index, item] of imageItems.entries()) {
        assert.strictEqual(item.title, "Generate image");
        if (item.type !== "dynamic_tool") continue;
        assert.deepEqual(item.input, {
          prompt: "A tree shaped like T3",
          transparent_background: true,
        });
        const image = images[index]!;
        assert.deepEqual(
          item.output,
          Object.fromEntries(
            Object.entries({ status: "completed", ...image }).filter(([, value]) => value != null),
          ),
        );
      }
      const messages = assistantMessages(harness.events);
      assert.strictEqual(messages.at(-1)?.message.text, expected);
      assert.strictEqual(messages.at(-1)?.message.streaming, false);
      assert.strictEqual(new Set(messages.map(({ message }) => message.id)).size, 1);
      // Image bytes stay with Codex; clients load the saved file.
      assert.notInclude(encodeUnknownJson(harness.events), result);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["complete", "stop"] as const)(
    "retains generating images after settlement until %s",
    (outcome) =>
      Effect.gen(function* () {
        const scenario = "codex-retained-image";
        const base = finalAnswerTranscript(scenario, [{ id: "answer", text: "Done." }]);
        const completions = {
          first: yield* Deferred.make<void>(),
          second: yield* Deferred.make<void>(),
        };
        const projected = yield* Deferred.make<void>();
        const drained = yield* Deferred.make<void>();
        const firstText = "Done.\n\n![](</tmp/first.png>)";
        const imageEvent = (image: "first" | "second", phase: "started" | "completed") => ({
          type: "emit_inbound" as const,
          label: `${image}-${phase}`,
          frame: {
            method: `item/${phase}`,
            params: {
              threadId: `native-${scenario}-thread`,
              turnId: `native-${scenario}-turn`,
              item: {
                type: "imageGeneration",
                id: image,
                revisedPrompt: "A friendly green tree",
                transparentBackground: true,
                status: phase === "started" ? "inProgress" : "completed",
                result: "",
                ...(phase === "completed" ? { savedPath: `/tmp/${image}.png` } : {}),
              },
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...base.entries.slice(0, -2),
              imageEvent("first", "started"),
              imageEvent("second", "started"),
              ...base.entries.slice(-2),
              imageEvent("first", "completed"),
              imageEvent("second", "completed"),
            ],
          }),
          (event) =>
            event.type === "message.updated" && event.message.text === firstText
              ? Deferred.succeed(projected, undefined)
              : event.type === "background_work.updated" && !event.pending
                ? Deferred.succeed(drained, undefined)
                : Effect.void,
          undefined,
          undefined,
          (entry) =>
            entry.label === "first-completed"
              ? Deferred.await(completions.first)
              : entry.label === "second-completed"
                ? Deferred.await(completions.second)
                : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-retained-image"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* harness.firstTerminal;
        const pending = Effect.all([
          harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
          harness.hasPendingBackgroundWork,
        ]);
        assert.deepEqual(yield* pending, [true, true]);
        assert.strictEqual(assistantMessages(harness.events).at(-1)?.message.text, "Done.");
        const cleared = () =>
          harness.events.some((e) => e.type === "background_work.updated" && !e.pending);

        if (outcome === "complete") {
          yield* Deferred.succeed(completions.first, undefined);
          yield* Deferred.await(projected);
          // The second image is still generating, so the first must not release the turn.
          assert.deepEqual(yield* pending, [true, true]);
          assert.isFalse(cleared());
          yield* Deferred.succeed(completions.second, undefined);
        } else {
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: harness.terminalEvents()[0]!.providerTurnId,
            requestRuntimeRestart: true,
          });
        }
        yield* Deferred.await(drained);
        assert.deepEqual(yield* pending, [false, false]);
        assert.lengthOf(harness.terminalEvents(), 1);
        const imageItems = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.toolName === "image_gen.imagegen"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          imageItems.slice(0, 2).map((item) => item.status),
          ["running", "running"],
        );
        for (const id of new Set(imageItems.map((item) => item.id))) {
          const updates = imageItems.filter((item) => item.id === id);
          assert.lengthOf(updates, 2);
          assert.strictEqual(
            updates[1]?.status,
            outcome === "complete" ? "completed" : "cancelled",
          );
          assert.strictEqual(updates[1]?.ordinal, updates[0]?.ordinal);
          assert.deepEqual(updates[1]?.input, updates[0]?.input);
          assert.deepEqual(updates[1]?.input, {
            prompt: "A friendly green tree",
            transparent_background: true,
          });
        }
        // Run ingestion follows these updates, so they must bracket the terminal and the images.
        const indexOf = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
          harness.events.findIndex(predicate);
        const started = indexOf((e) => e.type === "background_work.updated" && e.pending);
        const terminal = indexOf((e) => e.type === "turn.terminal");
        const finished = indexOf((e) => e.type === "background_work.updated" && !e.pending);
        assert.isAtLeast(started, 0);
        assert.isAbove(terminal, started);
        assert.isAbove(finished, terminal);
        if (outcome === "complete") {
          const messages = assistantMessages(harness.events);
          const projectedBoth = indexOf(
            (e) =>
              e.type === "message.updated" &&
              e.message.text === `${firstText}\n\n![](</tmp/second.png>)`,
          );
          assert.isAbove(projectedBoth, terminal);
          assert.isAbove(finished, projectedBoth);
          assert.strictEqual(messages.at(-1)?.message.id, messages[0]?.message.id);
          assert.strictEqual(messages.at(-1)?.message.streaming, false);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("suppresses a trailing empty final answer after a non-empty final answer", () =>
    Effect.gen(function* () {
      const transcript = finalAnswerTranscript("codex-redundant-empty-final", [
        { id: "answer-non-empty", text: "CODEX_RECOVERY_OK" },
        { id: "answer-empty", text: "" },
      ]);
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-redundant-empty-final"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* harness.awaitTerminal(1);

      assert.deepEqual(
        assistantMessages(harness.events).map((event) => event.message.text),
        ["CODEX_RECOVERY_OK"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const BG_SCENARIO = "codex-bg-exec-wake";
  const BG_NATIVE_THREAD = "native-codex-bg-thread";
  const BG_NATIVE_TURN = "native-codex-bg-turn";
  const BG_COMMAND_ITEM = "call-codex-bg-command";
  const BG_COMMAND = "sleep 20 && echo CODEX_BG_WAKE_DONE";
  const BG_PROMPT = "Start the sleep in the background and reply STARTED.";

  const backgroundCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: BG_COMMAND_ITEM,
    command: BG_COMMAND,
    cwd: "/workspace",
    processId: "4242",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: BG_COMMAND }],
    aggregatedOutput: status === "completed" ? "CODEX_BG_WAKE_DONE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 25_000 : null,
  });

  const backgroundExecTranscript = makeCodexReplayTranscript({
    scenario: BG_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: BG_NATIVE_THREAD,
        nativeTurnId: BG_NATIVE_TURN,
        prompt: BG_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: backgroundCommandItem("inProgress"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-bg",
              text: "STARTED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: BG_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: backgroundCommandItem("completed"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  // A completed turn asks Codex which retained commands still have a live terminal.
  const backgroundTerminalLive = (id: number) => [
    {
      type: "expect_outbound" as const,
      label: "list-live-background-terminals",
      frame: {
        id,
        method: "thread/backgroundTerminals/list",
        params: { threadId: BG_NATIVE_THREAD },
      },
    },
    {
      type: "emit_inbound" as const,
      label: "list-live-background-terminals",
      frame: { id, result: { data: [{ processId: "4242" }], nextCursor: null } },
    },
  ];

  it.effect("marks a root command it wakes the agent for once the command finishes", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness({
        ...backgroundExecTranscript,
        entries: backgroundExecTranscript.entries.map((entry) =>
          entry.type === "emit_inbound" && entry.label === "item/completed/command-late"
            ? { ...entry, afterMs: 0 }
            : entry,
        ),
      });
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-command-completion-wake"),
          text: BG_PROMPT,
        }),
      );
      const commands = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [[event.turnItem.status, event.turnItem.completionWake]]
            : [],
        );
      yield* harness.until(
        () => harness.continuationRequests.length === 1 && commands().length === 2,
      );
      // Restart recovery reads this to keep the wake the restart cut.
      assert.deepEqual(commands(), [
        ["running", "always"],
        ["completed", "always"],
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { stop: "onStop", woken: ["CODEX_BG_OTHER_DONE"] },
    { stop: "onStopAbandoned", woken: ["CODEX_BG_OTHER_DONE", "CODEX_BG_WAKE_DONE"] },
  ] as const)("wakes for every command but the one the user stopped ($stop)", ({ stop, woken }) =>
    Effect.gen(function* () {
      // Same command and start as the stopped one, and it finishes first.
      const other = (status: "inProgress" | "completed") => ({
        ...backgroundCommandItem(status),
        id: "call-codex-bg-other",
        processId: "4243",
        aggregatedOutput: status === "completed" ? "CODEX_BG_OTHER_DONE\n" : null,
      });
      const [started, ...settle] = backgroundExecTranscript.entries.slice(-4, -1);
      const inbound = (label: string, method: string, item: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label,
        frame: {
          method,
          params: { item, threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN },
        },
      });
      const released = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `codex-bg-user-stop-${stop}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -4),
            started!,
            inbound("item/started/other", "item/started", other("inProgress")),
            ...settle,
            inbound("item/completed/other", "item/completed", other("completed")),
            inbound("item/completed/stopped", "item/completed", backgroundCommandItem("completed")),
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "item/completed/other" ? Deferred.await(released) : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-command-user-stop"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const [watcher] = harness.commandStopWatchers;
      assert.equal(watcher?.variable, "CODEX_TOOL_CALL_ID");
      yield* watcher!.onStop("not-a-command-of-this-session");
      yield* watcher!.onStop(BG_COMMAND_ITEM);
      if (stop === "onStopAbandoned") yield* watcher!.onStopAbandoned(BG_COMMAND_ITEM);
      yield* Deferred.succeed(released, undefined);
      yield* harness.until(
        () =>
          harness.events.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.status === "completed",
          ).length === 2 && harness.continuationRequests.length === woken.length,
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.deepEqual(
        harness.continuationRequests.map((request) => request.detail?.trim().split("\n").at(-1)),
        [...woken],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["released", "kept by a persistent monitor"] as const)(
    "ignores a cancelled command's late completion after its native thread closes (turn %s)",
    (turn) =>
      Effect.gen(function* () {
        const inbound = (
          label: string,
          method: string,
          params: object,
          afterMs?: number,
        ): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label,
          ...(afterMs === undefined ? {} : { afterMs }),
          frame: { method, params: { threadId: BG_NATIVE_THREAD, ...params } },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-bg-cancelled-thread-closed",
            entries: [
              ...backgroundExecTranscript.entries.slice(0, -2),
              ...(turn === "released"
                ? []
                : [
                    inbound("item/started/persistent-monitor", "item/started", {
                      turnId: BG_NATIVE_TURN,
                      item: {
                        type: "dynamicToolCall",
                        id: "persistent-monitor",
                        namespace: "grok",
                        tool: "monitor",
                        status: "inProgress",
                        arguments: { persistent: true, command: "tail -f" },
                      },
                    }),
                  ]),
              ...backgroundExecTranscript.entries.slice(-2, -1),
              {
                type: "expect_outbound",
                label: "list-background-terminals",
                frame: {
                  id: 4,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound",
                label: "list-background-terminals",
                frame: { id: 4, result: { data: [], nextCursor: null } },
              },
              inbound("thread/closed", "thread/closed", {}, 1_000),
              inbound(
                "item/completed/command-late",
                "item/completed",
                { turnId: BG_NATIVE_TURN, item: backgroundCommandItem("completed") },
                1_000,
              ),
            ],
          }),
        );
        const statuses = () =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
              ? [event.turnItem.status]
              : [],
          );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-bg-cancelled-thread-closed"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.until(() => statuses().includes("cancelled"));
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        assert.deepEqual(statuses(), ["running", "cancelled"]);
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("settles a command Codex never completed once its terminal is gone", () =>
    Effect.gen(function* () {
      const settled = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-bg-missing-completion",
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            {
              type: "expect_outbound",
              label: "list-background-terminals",
              frame: {
                id: 4,
                method: "thread/backgroundTerminals/list",
                params: { threadId: BG_NATIVE_THREAD },
              },
            },
            {
              type: "emit_inbound",
              label: "list-background-terminals",
              frame: { id: 4, result: { data: [], nextCursor: null } },
            },
            // The terminal can leave the list before Codex reports the command's result.
            {
              type: "emit_inbound",
              label: "item/completed/command-late",
              frame: {
                method: "item/completed",
                params: {
                  item: backgroundCommandItem("completed"),
                  threadId: BG_NATIVE_THREAD,
                  turnId: BG_NATIVE_TURN,
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "completed"
            ? Deferred.succeed(settled, undefined)
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-bg-missing-completion"),
          text: BG_PROMPT,
        }),
      );
      yield* Deferred.await(settled);
      yield* harness.until(() => harness.continuationRequests.length === 1);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [event.turnItem.status]
            : [],
        ),
        ["running", "cancelled", "completed"],
      );
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["completed"],
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 1);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    {
      name: "a sibling command finishes first",
      other: { processId: "4243" },
      live: ["4243"],
      expected: ["running", "cancelled", "completed"],
    },
    {
      name: "its process id is unknown and a terminal is unclaimed",
      other: undefined,
      live: ["9999"],
      expected: ["running", "completed"],
    },
  ] as const)("routes a late command result when $name", ({ other, live, expected }) =>
    Effect.gen(function* () {
      const inbound = (label: string, method: string, item: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label,
        frame: { method, params: { item, threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN } },
      });
      const sibling = (status: "inProgress" | "completed") => ({
        ...backgroundCommandItem(status),
        id: "call-codex-bg-other",
        processId: other?.processId ?? null,
      });
      const [, ...settle] = backgroundExecTranscript.entries.slice(-4, -1);
      const settled = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `codex-bg-late-result-${other === undefined ? "no-pid" : "sibling"}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -4),
            other === undefined
              ? inbound("item/started/command", "item/started", {
                  ...backgroundCommandItem("inProgress"),
                  processId: null,
                })
              : backgroundExecTranscript.entries.at(-4)!,
            ...(other === undefined
              ? []
              : [inbound("item/started/other", "item/started", sibling("inProgress"))]),
            ...settle,
            {
              type: "expect_outbound",
              label: "list-background-terminals",
              frame: {
                id: 4,
                method: "thread/backgroundTerminals/list",
                params: { threadId: BG_NATIVE_THREAD },
              },
            },
            {
              type: "emit_inbound",
              label: "list-background-terminals",
              frame: {
                id: 4,
                result: { data: live.map((processId) => ({ processId })), nextCursor: null },
              },
            },
            ...(other === undefined
              ? []
              : [inbound("item/completed/other", "item/completed", sibling("completed"))]),
            inbound(
              "item/completed/command-late",
              "item/completed",
              backgroundCommandItem("completed"),
            ),
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
          event.turnItem.status === "completed"
            ? Deferred.succeed(settled, undefined)
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-bg-late-result"),
          text: BG_PROMPT,
        }),
      );
      yield* Deferred.await(settled);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
            ? [event.turnItem.status]
            : [],
        ),
        [...expected],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("wakes with well-formed text when the cuts split an emoji", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-bg-wake-surrogate",
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            {
              type: "emit_inbound",
              label: "item/completed/command-late",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    ...backgroundCommandItem("completed"),
                    command: `${"c".repeat(199)}🚀`,
                    aggregatedOutput: `🚀${"x".repeat(999)}\n`,
                  },
                  threadId: BG_NATIVE_THREAD,
                  turnId: BG_NATIVE_TURN,
                  completedAtMs: 1782622465500,
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-bg-wake-surrogate"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.until(() => harness.continuationRequests.length > 0);
      assert.isTrue(harness.continuationRequests[0]?.detail?.isWellFormed());
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([false, true])(
    "keeps commands interrupted after native thread closure (persistent tool: %s)",
    (retainContext) =>
      Effect.gen(function* () {
        const notification = (method: string, params: unknown) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params },
        });
        const monitor = (status: "inProgress" | "completed") =>
          notification(status === "inProgress" ? "item/started" : "item/completed", {
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            item: {
              type: "dynamicToolCall",
              id: "persistent-monitor",
              namespace: "grok",
              tool: "monitor",
              status,
              arguments: { persistent: true, command: "tail -f" },
            },
          });
        // Replies fence notification handling on the same protocol reader.
        const unsubscribe = (id: number, notifications: ReturnType<typeof notification>[] = []) => [
          {
            type: "expect_outbound" as const,
            label: `unsubscribe-${id}`,
            frame: { id, method: "thread/unsubscribe", params: { threadId: BG_NATIVE_THREAD } },
          },
          ...notifications,
          {
            type: "emit_inbound" as const,
            label: `unsubscribe-result-${id}`,
            frame: { id, result: { status: "notSubscribed" } },
          },
        ];
        const closed = notification("thread/closed", { threadId: BG_NATIVE_THREAD });
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-background-thread-closed-${retainContext}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -2),
            ...(retainContext ? [monitor("inProgress")] : []),
            backgroundExecTranscript.entries.at(-2)!,
            ...backgroundTerminalLive(4),
            ...unsubscribe(5),
            ...unsubscribe(6, [notification("thread/closed", { threadId: "unrelated-thread" })]),
            ...unsubscribe(7, [closed]),
            ...unsubscribe(8, [
              closed,
              notification("item/completed", {
                threadId: BG_NATIVE_THREAD,
                turnId: BG_NATIVE_TURN,
                item: backgroundCommandItem("completed"),
              }),
              ...(retainContext ? [monitor("completed")] : []),
            ]),
          ],
        });
        const interrupted = yield* Deferred.make<void>();
        const monitorCompleted = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) => {
          if (event.type !== "turn_item.updated") return Effect.void;
          if (
            event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
            event.turnItem.status === "interrupted"
          ) {
            return Deferred.succeed(interrupted, undefined);
          }
          return event.turnItem.nativeItemRef?.nativeId === "persistent-monitor" &&
            event.turnItem.status === "completed"
            ? Deferred.succeed(monitorCompleted, undefined)
            : Effect.void;
        });
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-thread-closed"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const unload = harness.runtime.unloadThread!({ providerThread: harness.providerThread });
        yield* unload;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        yield* unload;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        yield* unload;
        assert.equal(yield* harness.hasPendingBackgroundWork, retainContext);
        yield* Deferred.await(interrupted);
        yield* unload;
        if (retainContext) yield* Deferred.await(monitorCompleted);
        assert.deepEqual(
          {
            items: harness.events.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.turnItem.status]
                : [],
            ),
            nodes: harness.events.flatMap((event) =>
              event.type === "node.updated" &&
              event.node.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.node.status]
                : [],
            ),
            roots: harness.terminalEvents().map((event) => event.status),
            continuations: harness.continuationRequests.length,
          },
          {
            items: ["running", "interrupted"],
            nodes: ["running", "interrupted"],
            roots: ["completed"],
            continuations: 0,
          },
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { name: "waits for an idle unsubscribe's native close", subscribed: true },
    { name: "discards a close waiter when the thread was already unsubscribed", subscribed: false },
  ])("$name", ({ subscribed }) =>
    Effect.gen(function* () {
      const beforeClose = yield* Deferred.make<void>();
      const releaseClose = yield* Deferred.make<void>();
      const handoffDone = yield* Deferred.make<void>();
      const unsubscribe = (id: number, status: string) => [
        {
          type: "expect_outbound" as const,
          label: `unsubscribe-${id}`,
          frame: { id, method: "thread/unsubscribe", params: { threadId: BG_NATIVE_THREAD } },
        },
        {
          type: "emit_inbound" as const,
          label: `unsubscribe-result-${id}`,
          frame: { id, result: { status } },
        },
      ];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-unload-handoff",
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            ...backgroundTerminalLive(4),
            ...unsubscribe(5, subscribed ? "unsubscribed" : "notSubscribed"),
            ...unsubscribe(6, "notSubscribed"),
            ...(subscribed
              ? [
                  {
                    type: "emit_inbound" as const,
                    label: "thread-close",
                    frame: { method: "thread/closed", params: { threadId: BG_NATIVE_THREAD } },
                  },
                ]
              : []),
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "thread-close"
            ? Deferred.succeed(beforeClose, undefined).pipe(
                Effect.andThen(Deferred.await(releaseClose)),
              )
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-unload-handoff"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const unload = harness.runtime.unloadThread!;
      yield* unload({ providerThread: harness.providerThread });
      const handoffUnload = unload({
        providerThread: harness.providerThread,
        awaitClosed: true,
      });
      if (!subscribed) {
        yield* handoffUnload;
        return;
      }
      const handoff = yield* handoffUnload.pipe(
        Effect.tap(() => Deferred.succeed(handoffDone, undefined)),
        Effect.forkScoped,
      );
      yield* Deferred.await(beforeClose);
      yield* TestClock.adjust(1);
      assert.isFalse(yield* Deferred.isDone(handoffDone));
      yield* Deferred.succeed(releaseClose, undefined);
      yield* Fiber.join(handoff);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    {
      name: "stops the unclaimed terminal",
      live: ["9999"],
      newer: undefined,
      stopped: ["9999"],
      outcome: "interrupted",
    },
    {
      name: "treats a missing terminal as already gone",
      live: [],
      newer: undefined,
      stopped: [],
      outcome: "interrupted",
    },
    {
      name: "spares a terminal newer work claims",
      live: ["9999", "5555"],
      newer: "5555",
      stopped: ["9999"],
      outcome: "interrupted",
    },
    {
      name: "fails when newer work may own the terminal",
      live: ["9999"],
      newer: null,
      stopped: [],
      outcome: "running",
    },
    {
      name: "ends when an older Codex cannot list terminals",
      live: null,
      newer: undefined,
      stopped: [],
      outcome: "interrupted",
    },
  ] as const)(
    "Stop after the reply with an unknown process id: $name",
    ({ live, newer, stopped, outcome }) =>
      Effect.gen(function* () {
        const NEWER_TURN = "codex-bg-newer-turn";
        const inbound = (label: string, method: string, params: Record<string, unknown>) => ({
          type: "emit_inbound" as const,
          label,
          frame: { method, params: { threadId: BG_NATIVE_THREAD, ...params } },
        });
        const list = (id: number, processIds: ReadonlyArray<string> | null) => [
          {
            type: "expect_outbound" as const,
            label: `list-${id}`,
            frame: {
              id,
              method: "thread/backgroundTerminals/list",
              params: { threadId: BG_NATIVE_THREAD },
            },
          },
          {
            type: "emit_inbound" as const,
            label: `list-${id}`,
            frame: {
              id,
              ...(processIds === null
                ? {
                    error: {
                      code: -32600,
                      message: "Invalid request: unknown variant `thread/backgroundTerminals/list`",
                    },
                  }
                : {
                    result: {
                      data: processIds.map((processId) => ({ processId })),
                      nextCursor: null,
                    },
                  }),
            },
          },
        ];
        const newerTurnStart = backgroundExecTranscript.entries
          .filter((entry) => "label" in entry && entry.label === "turn/start")
          .map((entry) =>
            entry.type === "expect_outbound"
              ? { ...entry, frame: { ...(entry.frame as object), id: 5 } }
              : {
                  type: "emit_inbound" as const,
                  label: "turn/start",
                  frame: {
                    id: 5,
                    result: { turn: makeCodexReplayTurn({ id: NEWER_TURN, status: "inProgress" }) },
                  },
                },
          );
        const firstId = newer === undefined ? 5 : 6;
        const newerStarted = yield* Deferred.make<void>();
        const terminated: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `codex-bg-stop-unknown-process-${outcome}-${live?.length}`,
            entries: [
              ...backgroundExecTranscript.entries.slice(0, -4),
              inbound("item/started/command", "item/started", {
                turnId: BG_NATIVE_TURN,
                item: { ...backgroundCommandItem("inProgress"), processId: null },
              }),
              ...backgroundExecTranscript.entries.slice(-3, -1),
              ...list(4, ["9999"]),
              ...(newer === undefined
                ? []
                : [
                    ...newerTurnStart,
                    inbound("turn/started/newer", "turn/started", {
                      turn: makeCodexReplayTurn({ id: NEWER_TURN, status: "inProgress" }),
                    }),
                    inbound("item/started/newer", "item/started", {
                      turnId: NEWER_TURN,
                      item: {
                        ...backgroundCommandItem("inProgress"),
                        id: "call-codex-bg-newer",
                        processId: newer,
                      },
                    }),
                  ]),
              ...list(firstId, live),
              ...stopped.flatMap((processId, index) => [
                {
                  type: "expect_outbound" as const,
                  label: `terminate-${processId}`,
                  frame: {
                    id: firstId + 1 + index,
                    method: "thread/backgroundTerminals/terminate",
                    params: { threadId: BG_NATIVE_THREAD, processId },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: `terminate-${processId}`,
                  frame: { id: firstId + 1 + index, result: { terminated: true } },
                },
              ]),
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call-codex-bg-newer"
              ? Deferred.succeed(newerStarted, undefined)
              : Effect.void,
          (method, params) =>
            Effect.sync(() => {
              if (method === "thread/backgroundTerminals/terminate") {
                terminated.push((params as { readonly processId: string }).processId);
              }
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-bg-stop-unknown"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        if (newer !== undefined) {
          yield* harness.runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-codex-bg-newer"),
              text: BG_PROMPT,
            }),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
          });
          yield* Deferred.await(newerStarted);
        }
        const stop = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: terminal.providerTurnId,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.result);
        assert.equal(stop._tag, outcome === "running" ? "Failure" : "Success");
        assert.deepEqual(terminated, [...stopped]);
        const statuses = () =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
              ? [event.turnItem.status]
              : [],
          );
        if (outcome === "interrupted") yield* harness.until(() => statuses().length === 2);
        assert.deepEqual(
          statuses(),
          outcome === "running" ? ["running"] : ["running", "interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { name: "a second Stop ends it", processId: "4242", late: false },
    { name: "a second Stop ends it without its process id", processId: null, late: false },
    { name: "its own exit starts no new turn", processId: "4242", late: true },
  ] as const)("a command the first Stop could not end: $name", ({ processId, late }) =>
    Effect.gen(function* () {
      const inbound = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId: BG_NATIVE_THREAD, ...params } },
      });
      const exchange = (
        id: number,
        method: string,
        params: Record<string, unknown>,
        reply: Record<string, unknown>,
      ) => [
        {
          type: "expect_outbound" as const,
          label: method,
          frame: { id, method, params: { threadId: BG_NATIVE_THREAD, ...params } },
        },
        { type: "emit_inbound" as const, label: method, frame: { id, ...reply } },
      ];
      const stopCommand = (id: number, reply: Record<string, unknown>) => [
        ...(processId === null
          ? exchange(
              id,
              "thread/backgroundTerminals/list",
              {},
              { result: { data: [{ processId: "4242" }], nextCursor: null } },
            )
          : []),
        ...exchange(
          processId === null ? id + 1 : id,
          "thread/backgroundTerminals/terminate",
          { processId: "4242" },
          reply,
        ),
      ];
      const failed = { error: { code: -32603, message: "cannot terminate" } };
      const command = {
        turnId: BG_NATIVE_TURN,
        item: { ...backgroundCommandItem("inProgress"), processId },
      };
      const turnInterrupted = inbound("turn/completed", {
        turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "interrupted" }),
      });
      const commandStarted = yield* Deferred.make<void>();
      const firstStopFailed = yield* Deferred.make<void>();
      let terminations = 0;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `codex-second-stop-${processId}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -4),
            inbound("item/started", command),
            ...exchange(4, "turn/interrupt", { turnId: BG_NATIVE_TURN }, { result: {} }),
            // A known process id is tried again once the turn has ended.
            ...(processId === null ? [] : stopCommand(5, failed)),
            turnInterrupted,
            ...(processId === null ? stopCommand(5, failed) : stopCommand(6, failed)),
            ...(late
              ? [
                  inbound("item/completed", {
                    turnId: BG_NATIVE_TURN,
                    item: backgroundCommandItem("completed"),
                  }),
                ]
              : stopCommand(7, { result: { terminated: true } })),
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
            ? Deferred.succeed(commandStarted, undefined)
            : Effect.void,
        (method) =>
          Effect.sync(() => {
            if (method === "thread/backgroundTerminals/terminate") terminations += 1;
          }),
        undefined,
        (entry) =>
          entry.label === "item/completed" ? Deferred.await(firstStopFailed) : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-second-stop"),
          text: BG_PROMPT,
        }),
      );
      yield* Deferred.await(commandStarted);
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const interrupt = harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.result);
      assert.equal((yield* interrupt)._tag, "Failure");
      assert.equal(yield* harness.hasPendingBackgroundWork, true);
      if (late) {
        yield* Deferred.succeed(firstStopFailed, undefined);
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
              event.turnItem.status === "completed",
          ),
        );
        // Stop finds nothing left, which also shows the exit was handled in full.
        assert.equal((yield* interrupt)._tag, "Success");
        assert.equal(harness.continuationRequests.length, 0);
        return;
      }
      const before = terminations;
      assert.equal((yield* interrupt)._tag, "Success");
      assert.equal(terminations, before + 1);
      assert.equal(yield* harness.hasPendingBackgroundWork, false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "ends with its thread, which loads again", scenario: "unloaded" },
    { name: "stays ended when the reload has to wait for the next turn", scenario: "reload_fails" },
    { name: "stays ended when a compaction has to reload", scenario: "reload_fails_compact" },
    { name: "stays ended when added history has to reload", scenario: "reload_fails_inject" },
    { name: "stays running until Force stop unloads its thread", scenario: "never_closes" },
    { name: "stays running while newer work uses the thread", scenario: "newer_turn" },
    { name: "ends when its own turn is stopped", scenario: "running" },
    { name: "ends on the next Stop of its own turn", scenario: "running_never_closes" },
  ] as const)("Stop and a persistent tool: it $name", ({ scenario }) =>
    Effect.gen(function* () {
      const running = scenario === "running" || scenario === "running_never_closes";
      const reloadFails = scenario.startsWith("reload_fails");
      const neverCloses = scenario === "never_closes" || scenario === "running_never_closes";
      const MONITOR = "persistent-monitor";
      const NEWER_TURN = "codex-persistent-newer-turn";
      const inbound = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId: BG_NATIVE_THREAD, ...params } },
      });
      const exchange = (
        id: number,
        method: string,
        params: Record<string, unknown>,
        reply: Record<string, unknown>,
      ) => [
        { type: "expect_outbound" as const, label: method, frame: { id, method, params } },
        { type: "emit_inbound" as const, label: method, frame: { id, ...reply } },
      ];
      const newerTurnStart = (id: number) => [
        ...backgroundExecTranscript.entries
          .filter((entry) => "label" in entry && entry.label === "turn/start")
          .map((entry) =>
            entry.type === "expect_outbound"
              ? { ...entry, frame: { ...(entry.frame as object), id } }
              : {
                  type: "emit_inbound" as const,
                  label: "turn/start",
                  frame: {
                    id,
                    result: { turn: makeCodexReplayTurn({ id: NEWER_TURN, status: "inProgress" }) },
                  },
                },
          ),
        inbound("turn/started", {
          turn: makeCodexReplayTurn({ id: NEWER_TURN, status: "inProgress" }),
        }),
      ];
      const reload = (id: number, reply: Record<string, unknown>) => [
        ...exchange(
          id,
          "config/read",
          { cwd: "/workspace", includeLayers: false },
          { result: { config: {}, origins: {} } },
        ),
        ...exchange(
          id + 1,
          "thread/resume",
          {
            threadId: BG_NATIVE_THREAD,
            excludeTurns: true,
            config: CodexAdapterV2.CODEX_THREAD_CONFIG,
          },
          reply,
        ),
      ];
      const loaded = { result: { thread: { id: BG_NATIVE_THREAD, updatedAt: 1782622450 } } };
      const unsubscribed = (id: number) =>
        exchange(
          id,
          "thread/unsubscribe",
          { threadId: BG_NATIVE_THREAD },
          { result: { status: "unsubscribed" } },
        );
      const interrupted = [
        ...exchange(
          4,
          "turn/interrupt",
          { threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN },
          { result: {} },
        ),
        inbound("turn/completed", {
          turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "interrupted" }),
        }),
      ];
      const requests: Array<string> = [];
      const unsubscribeSent = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `codex-persistent-tool-stop-${scenario}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -4),
            inbound("item/started", {
              turnId: BG_NATIVE_TURN,
              item: {
                type: "dynamicToolCall",
                id: MONITOR,
                namespace: "grok",
                tool: "monitor",
                status: "inProgress",
                arguments: { persistent: true, command: "tail -f" },
              },
            }),
            ...(running ? interrupted : backgroundExecTranscript.entries.slice(-3, -1)),
            ...(scenario === "newer_turn" ? newerTurnStart(4) : unsubscribed(running ? 5 : 4)),
            ...(scenario === "running" ? [inbound("thread/closed", {}), ...reload(6, loaded)] : []),
            ...(scenario === "never_closes"
              ? [...unsubscribed(5), inbound("thread/closed", {})]
              : []),
            ...(scenario === "running_never_closes"
              ? [...unsubscribed(6), inbound("thread/closed", {}), ...reload(7, loaded)]
              : []),
            ...(scenario === "unloaded" || reloadFails ? [inbound("thread/closed", {})] : []),
            ...(scenario === "unloaded" ? reload(5, loaded) : []),
            ...(reloadFails
              ? [
                  ...reload(5, { error: { code: -32603, message: "cannot load" } }),
                  ...reload(7, loaded),
                  ...(scenario === "reload_fails_compact"
                    ? exchange(
                        9,
                        "thread/compact/start",
                        { threadId: BG_NATIVE_THREAD },
                        { result: {} },
                      )
                    : scenario === "reload_fails_inject"
                      ? exchange(
                          9,
                          "thread/inject_items",
                          {
                            threadId: BG_NATIVE_THREAD,
                            items: [
                              {
                                type: "message",
                                role: "user",
                                content: [{ type: "input_text", text: "Earlier work" }],
                              },
                            ],
                          },
                          { result: {} },
                        )
                      : newerTurnStart(9)),
                ]
              : []),
          ],
        }),
        undefined,
        (method) =>
          Effect.sync(() => void requests.push(method)).pipe(
            Effect.andThen(
              method === "thread/unsubscribe"
                ? Deferred.succeed(unsubscribeSent, undefined)
                : Effect.void,
            ),
          ),
      );
      const startTurn = Effect.fnUntraced(function* (attempt: string, ordinal: number) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(attempt),
            text: BG_PROMPT,
          }),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
        });
      });
      yield* startTurn("attempt-codex-persistent-stop", 1);
      const statuses = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === MONITOR
            ? [event.turnItem.status]
            : [],
        );
      if (running) yield* harness.until(() => statuses().length === 1);
      else yield* harness.firstTerminal;
      const providerTurnId = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      if (scenario === "newer_turn") yield* startTurn("attempt-codex-persistent-newer", 2);
      const interrupt = harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.result);
      const stopping = yield* interrupt.pipe(Effect.forkScoped);
      const stop = yield* neverCloses
        ? Deferred.await(unsubscribeSent).pipe(
            Effect.andThen(
              Effect.raceFirst(
                Fiber.join(stopping),
                Effect.forever(TestClock.adjust("15 seconds")),
              ),
            ),
          )
        : Fiber.join(stopping);
      const ended = !neverCloses && scenario !== "newer_turn";
      assert.equal(stop._tag, ended ? "Success" : "Failure");
      if (neverCloses && stop._tag === "Failure") {
        // Only this error offers Force stop instead of retrying ahead of the next message.
        assert.equal(stop.failure._tag, "ProviderAdapterInterruptTimeoutError");
      }
      assert.equal(requests.includes("thread/unsubscribe"), scenario !== "newer_turn");
      const settled = ended || running;
      if (settled) yield* harness.until(() => statuses().length === 2);
      assert.deepEqual(statuses(), settled ? ["running", "interrupted"] : ["running"]);
      assert.equal(yield* harness.hasPendingBackgroundWork, !ended);
      if (scenario === "never_closes") {
        yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
        yield* harness.until(() => statuses().length === 2);
        assert.deepEqual(statuses(), ["running", "interrupted"]);
      }
      if (scenario === "running_never_closes") {
        assert.equal((yield* interrupt)._tag, "Success");
        assert.equal(yield* harness.hasPendingBackgroundWork, false);
      }
      if (scenario === "reload_fails") yield* startTurn("attempt-codex-persistent-next", 2);
      if (scenario === "reload_fails_compact") {
        yield* harness.runtime.compactThread!({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-persistent-compact"),
            text: "/compact",
          }),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
        });
      }
      if (scenario === "reload_fails_inject") {
        assert.isTrue(
          yield* harness.runtime.injectHistory!({
            providerThread: harness.providerThread,
            messages: [],
            context: "Earlier work",
          }),
        );
      }
      assert.equal(
        requests.filter((method) => method === "thread/resume").length,
        reloadFails ? 2 : scenario === "unloaded" || running ? 1 : 0,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const backgroundStopCases = [true, false, "still_running", "thread_unloaded"] as const;
  const makeBackgroundStopTranscript = (terminated: (typeof backgroundStopCases)[number]) => {
    const stillRunning = terminated === "still_running";
    return makeCodexReplayTranscript({
      scenario: `codex-bg-stop-${terminated}`,
      entries: [
        ...backgroundExecTranscript.entries.slice(0, -1),
        ...backgroundTerminalLive(4),
        {
          type: "expect_outbound",
          label: "terminate-background-command",
          frame: {
            id: 5,
            method: "thread/backgroundTerminals/terminate",
            params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
          },
        },
        {
          type: "emit_inbound",
          label: "terminate-background-command",
          frame:
            terminated === "thread_unloaded"
              ? {
                  id: 5,
                  error: { code: -32600, message: `thread not found: ${BG_NATIVE_THREAD}` },
                }
              : { id: 5, result: { terminated: terminated === true } },
        },
        ...(terminated === false || stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 6,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: {
                  id: 6,
                  result: { data: stillRunning ? [{ processId: "4242" }] : [], nextCursor: null },
                },
              },
            ]
          : []),
        ...(stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 7,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 7, result: { terminated: false } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 8,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 8, result: { data: [{ processId: "4242" }], nextCursor: null } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 9,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 9, result: { terminated: true } },
              },
            ]
          : []),
        backgroundExecTranscript.entries.at(-1)!,
      ],
    });
  };

  it.effect.each(backgroundStopCases)(
    "stops a command after root completion when termination returns %s",
    (terminated) => {
      const stillRunning = terminated === "still_running";
      const transcript = makeBackgroundStopTranscript(terminated);
      return Effect.gen(function* () {
        const stopped = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted"
            ? Deferred.succeed(stopped, undefined)
            : Effect.void,
        );
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-bg-stop"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        assert.equal(terminal.status, "completed");
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!({
            ...harness.providerThread,
            id: ProviderThreadId.make("unrelated-provider-thread"),
          }),
        );
        if (stillRunning) {
          const failed = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: terminal.providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.exit);
          assert.equal(failed._tag, "Failure");
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
        }
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: stillRunning
            ? ProviderTurnId.make("later-completed-turn")
            : terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* Deferred.await(stopped);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
    },
  );
  it.effect("stops a completed run's background command without a client-supplied run", () => {
    const transcript = makeBackgroundStopTranscript(true);
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stop-workspace-" });
      const localTranscript = yield* decodeReplayTranscriptJson(
        (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
          yield* encodeStringJson("/workspace"),
          yield* encodeStringJson(cwd),
        ),
      );
      const replayDriver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(localTranscript, "Background stop"),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      assert.equal(
        Number(yield* spawner.exitCode(ChildProcess.make("git", ["init", "--quiet"], { cwd }))),
        0,
      );
      assert.equal(
        Number(
          yield* spawner.exitCode(
            ChildProcess.make(
              "git",
              [
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--allow-empty",
                "--quiet",
                "-m",
                "Initial commit",
              ],
              { cwd },
            ),
          ),
        ),
        0,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-stop");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-background-stop"),
          threadId,
          projectId: ProjectId.make("project:background-stop"),
          title: "Background stop",
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-background-stop"),
          threadId,
          messageId: MessageId.make("message:background-stop"),
          text: BG_PROMPT,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        assert.isNull((yield* Ref.get(replayDriver.state)).failure);
        yield* Fiber.join(completed);
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.at(-1)!;
        assert.equal(run.status, "completed");
        assert.equal(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks?.length,
          1,
        );
        const stopped = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "command_execution" &&
              event.payload.status === "interrupted",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-background-command"),
          threadId,
        });
        yield* worker.drain();
        yield* Fiber.join(stopped);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "completed",
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
          [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "codex-background-stop", runtimePolicyOverride: { cwd } },
            CodexAdapterV2Testkit.layer({
              transcript: localTranscript,
              driver: replayDriver,
            }),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  });

  it.effect("ends a background command when its Codex process is gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stale-workspace-" });
      const staleTranscript = makeCodexReplayTranscript({
        scenario: "codex-bg-stop-untracked",
        entries: [
          ...backgroundExecTranscript.entries.slice(0, -1),
          { type: "runtime_exit", status: "success" },
        ],
      });
      const localTranscript = yield* decodeReplayTranscriptJson(
        (yield* encodeReplayTranscriptJson(staleTranscript)).replaceAll(
          yield* encodeStringJson("/workspace"),
          yield* encodeStringJson(cwd),
        ),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const args of [
        ["init", "--quiet"],
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "Initial commit",
        ],
      ]) {
        assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
      }
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-stop-untracked");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-background-stop-untracked"),
          threadId,
          projectId: ProjectId.make("project:background-stop-untracked"),
          title: "Background stop untracked",
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-background-stop-untracked"),
          threadId,
          messageId: MessageId.make("message:background-stop-untracked"),
          text: BG_PROMPT,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* Fiber.join(settled);
        yield* worker.drain();
        // regression: #37290 the command stayed running, and the thread waiting, until Stop.
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "command_execution" ? [item.status] : [],
          ),
          ["interrupted"],
        );
        assert.equal(projection.runs.at(-1)?.status, "completed");
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
          [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "codex-background-stop-untracked", runtimePolicyOverride: { cwd } },
            CodexAdapterV2Testkit.layer({
              transcript: withConfigReads(localTranscript, "Background stop untracked"),
            }),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("records a command's late result after its run stopped listening", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-late-result-workspace-" });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-bg-late-result",
        entries: [
          ...backgroundExecTranscript.entries.slice(0, -1),
          {
            type: "expect_outbound",
            label: "list-background-terminals",
            frame: {
              id: 4,
              method: "thread/backgroundTerminals/list",
              params: { threadId: BG_NATIVE_THREAD },
            },
          },
          {
            type: "emit_inbound",
            label: "list-background-terminals",
            frame: { id: 4, result: { data: [], nextCursor: null } },
          },
          {
            type: "emit_inbound",
            label: "item/completed/command-late",
            frame: {
              method: "item/completed",
              params: {
                item: backgroundCommandItem("completed"),
                threadId: BG_NATIVE_THREAD,
                turnId: BG_NATIVE_TURN,
              },
            },
          },
        ],
      });
      const localTranscript = withConfigReads(
        yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
            yield* encodeStringJson("/workspace"),
            yield* encodeStringJson(cwd),
          ),
        ),
        "Background late result",
      );
      const released = yield* Deferred.make<void>();
      const replayDriver = yield* CodexReplay.makeReplayDriver(localTranscript, {
        beforeEmitInbound: (entry) =>
          entry.label === "item/completed/command-late" ? Deferred.await(released) : Effect.void,
      });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const args of [
        ["init", "--quiet"],
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "Initial commit",
        ],
      ]) {
        assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
      }
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:background-late-result");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-background-late-result"),
          threadId,
          projectId: ProjectId.make("project:background-late-result"),
          title: "Background late result",
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const commandStatus = (status: string) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "command_execution" &&
                event.payload.status === status,
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
        const cancelled = yield* commandStatus("cancelled");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-background-late-result"),
          threadId,
          messageId: MessageId.make("message:background-late-result"),
          text: BG_PROMPT,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* Fiber.join(cancelled);
        yield* worker.drain();
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "completed",
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
          [],
        );
        const completed = yield* commandStatus("completed");
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(completed);
        yield* worker.drain();
        assert.isNull((yield* Ref.get(replayDriver.state)).failure);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
            item.type === "command_execution" ? [[item.status, item.exitCode, item.output]] : [],
          ),
          [["completed", 0, "CODEX_BG_WAKE_DONE\n"]],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "codex-background-late-result", runtimePolicyOverride: { cwd } },
            CodexAdapterV2Testkit.layer({ transcript: localTranscript, driver: replayDriver }),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  const INTERRUPT_SCENARIO = "codex-interrupt-mid-command";
  const INTERRUPT_NATIVE_THREAD = "native-codex-interrupt-thread";
  const INTERRUPT_NATIVE_TURN = "native-codex-interrupt-turn";
  const INTERRUPT_COMMAND_ITEM = "exec-codex-interrupt-command";
  const INTERRUPT_COMMAND_ITEM_TWO = "exec-codex-interrupt-command-two";
  const INTERRUPT_CHILD_COMMAND_ITEM = "exec-codex-interrupt-child-command";
  const INTERRUPT_CHILD_NATIVE_THREAD = "native-codex-interrupt-child-thread";
  const INTERRUPT_CHILD_NATIVE_TURN = "native-codex-interrupt-child-turn";
  const INTERRUPT_LATE_CHILD_NATIVE_TURN = "native-codex-interrupt-late-child-turn";
  const INTERRUPT_COMMAND = "bash -c 'sleep 30; echo SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE'";
  const INTERRUPT_COMMAND_TWO = "bash -c 'sleep 20; echo SECOND_COMMAND'";
  const INTERRUPT_PROMPT = "Run a long foreground command and wait until interrupted.";

  const interruptCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: INTERRUPT_COMMAND_ITEM,
    command: INTERRUPT_COMMAND,
    cwd: "/workspace",
    processId: "57680",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND }],
    aggregatedOutput: status === "completed" ? "SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 30_000 : null,
  });

  const interruptMidCommandTranscript = makeCodexReplayTranscript({
    scenario: INTERRUPT_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: interruptCommandItem("inProgress"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt",
        frame: { id: 4, result: {} },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-two-after-interrupt-response",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_COMMAND_ITEM_TWO,
              command: INTERRUPT_COMMAND_TWO,
              processId: "57681",
              commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND_TWO }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440600,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_NATIVE_TURN,
              status: "interrupted",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: {
          id: 5,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: { id: 5, result: { terminated: false } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/list",
          params: { threadId: INTERRUPT_NATIVE_THREAD },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: { id: 6, result: { data: [], nextCursor: null } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: {
          id: 7,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57681" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: { id: 7, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: interruptCommandItem("completed"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  it.effect("contains commands that start before and after the interrupt response", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptMidCommandTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-mid-command"),
          text: INTERRUPT_PROMPT,
        }),
      );

      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "running",
        ),
      );

      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated",
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");

      const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
      assert.isAtLeast(terminalIndex, 0);

      let lastCommandBeforeTerminal:
        | Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>
        | undefined;
      for (let index = 0; index < terminalIndex; index++) {
        const event = harness.events[index];
        if (event?.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
          lastCommandBeforeTerminal = event;
        }
      }
      assert.isDefined(lastCommandBeforeTerminal);
      assert.equal(lastCommandBeforeTerminal.turnItem.status, "interrupted");
      assert.isNotNull(lastCommandBeforeTerminal.turnItem.completedAt);

      const interruptedCommandsBeforeTerminal = harness.events
        .slice(0, terminalIndex)
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted"
            ? [event.turnItem.input]
            : [],
        )
        .sort();
      assert.deepEqual(
        interruptedCommandsBeforeTerminal,
        [INTERRUPT_COMMAND, INTERRUPT_COMMAND_TWO].sort(),
      );

      const interruptedCommandIndex = harness.events.findIndex(
        (event, index) =>
          index < terminalIndex &&
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "interrupted",
      );
      assert.isAbove(
        terminalIndex,
        interruptedCommandIndex,
        "command terminalization must precede turn.terminal",
      );

      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("30 seconds");
      for (let attempt = 0; attempt < 100; attempt++) {
        yield* Effect.yieldNow;
      }
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.terminalEvents(), 1);

      const postTerminalCommandUpdates = harness.events.filter(
        (event, index) =>
          index > terminalIndex &&
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution",
      );
      assert.lengthOf(
        postTerminalCommandUpdates,
        0,
        "late item/completed after interrupt must not project",
      );

      const commandUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn_item.updated" }
        > => event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      assert.isAtLeast(commandUpdates.length, 2, "start + interrupt terminalization");
      assert.equal(commandUpdates[commandUpdates.length - 1]?.turnItem.status, "interrupted");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const interruptSubagentCommandTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-command",
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-interrupt-subagent",
              kind: "started",
              agentThreadId: INTERRUPT_CHILD_NATIVE_THREAD,
              agentPath: "/root/stop_hold",
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/started/child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/child-command",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_CHILD_COMMAND_ITEM,
              processId: "57682",
            },
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
            startedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/root",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/root",
        frame: { id: 4, result: {} },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child",
        frame: {
          id: 5,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child",
        frame: { id: 5, result: {} },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_CHILD_NATIVE_THREAD, processId: "57682" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: { id: 6, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: INTERRUPT_NATIVE_TURN, status: "interrupted" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/child-completed-race",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "completed",
            }),
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  const assertChildProviderTerminalBeforeRoot = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    rootThreadId: ThreadId,
  ) => {
    const terminalIndex = events.findIndex((event) => event.type === "turn.terminal");
    const childProviderTurnIndex = events.findIndex(
      (event) =>
        event.type === "provider_turn.updated" &&
        event.threadId !== rootThreadId &&
        event.providerTurn.status === "interrupted",
    );
    const childProviderThreadIndex = events.findIndex(
      (event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.appThreadId !== rootThreadId &&
        event.providerThread.status === "idle",
    );
    assert.isAtLeast(childProviderTurnIndex, 0, "child provider turn must terminalize");
    assert.isAtLeast(childProviderThreadIndex, 0, "child provider thread must become idle");
    assert.isAbove(
      terminalIndex,
      childProviderTurnIndex,
      "child provider turn must terminalize before the root run",
    );
    assert.isAbove(
      terminalIndex,
      childProviderThreadIndex,
      "child provider thread must become idle before the root run",
    );
  };

  it.effect("contains descendant commands and keeps Stop authoritative", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptSubagentCommandTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-command"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
            event.turnItem.status === "running",
        ),
      );
      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });

      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      const childCommandUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn_item.updated" }
        > =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM,
      );
      assert.equal(childCommandUpdates.at(-1)?.turnItem.status, "interrupted");
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      assert.isDefined(
        harness
          .subagentUpdates()
          .find((event) => event.subagent.status === "running" && event.subagent.progress),
        "a running native subagent reports its child's current command as progress",
      );
      assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const rootCompletionIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
  );
  const interruptLateSubagentTurnTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-late-subagent-turn",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, rootCompletionIndex),
      {
        type: "emit_inbound",
        label: "turn/started/late-child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      ...interruptSubagentCommandTranscript.entries.slice(rootCompletionIndex, -1),
      {
        type: "expect_outbound",
        label: "turn/interrupt/late-child",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/late-child",
        frame: { id: 7, result: {} },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("interrupts descendants that start after the initial Stop snapshot", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(interruptLateSubagentTurnTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-interrupt-late-subagent-turn"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
            event.turnItem.status === "running",
        ),
      );
      const providerTurnId = harness.events.find(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
      )?.providerTurn.id;
      assert.isDefined(providerTurnId);

      const interruptFiber = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
        ),
      );
      yield* Fiber.join(interruptFiber);

      yield* harness.awaitTerminal(1);
      const lateChildUpdates = harness.events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_turn.updated" }
        > =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
      );
      assert.equal(lateChildUpdates.at(-1)?.providerTurn.status, "interrupted");
      assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const rootInterruptIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && entry.label === "turn/interrupt/root",
  );
  const rollbackWithRunningSubagentTranscript = (
    command: "identified" | "unidentified" | "unlisted",
  ) => {
    const readId = { identified: 6, unidentified: 7, unlisted: 6 }[command];
    return makeCodexReplayTranscript({
      scenario: `codex-rollback-running-subagent-${command}`,
      entries: [
        ...interruptSubagentCommandTranscript.entries.slice(0, rootInterruptIndex).map((entry) =>
          command !== "identified" &&
          entry.type === "emit_inbound" &&
          entry.label === "item/started/child-command"
            ? {
                ...entry,
                frame: {
                  method: "item/started",
                  params: {
                    item: {
                      ...interruptCommandItem("inProgress"),
                      id: INTERRUPT_CHILD_COMMAND_ITEM,
                      processId: null,
                    },
                    threadId: INTERRUPT_CHILD_NATIVE_THREAD,
                    turnId: INTERRUPT_CHILD_NATIVE_TURN,
                    startedAtMs: 1782622441500,
                  },
                },
              }
            : entry,
        ),
        {
          type: "emit_inbound",
          label: "turn/completed/root",
          frame: {
            method: "turn/completed",
            params: {
              threadId: INTERRUPT_NATIVE_THREAD,
              turn: makeCodexReplayTurn({ id: INTERRUPT_NATIVE_TURN, status: "completed" }),
            },
          },
        },
        {
          type: "expect_outbound",
          label: "turn/interrupt/child",
          frame: {
            id: 4,
            method: "turn/interrupt",
            params: {
              threadId: INTERRUPT_CHILD_NATIVE_THREAD,
              turnId: INTERRUPT_CHILD_NATIVE_TURN,
            },
          },
        },
        { type: "emit_inbound", label: "turn/interrupt/child", frame: { id: 4, result: {} } },
        ...(command === "identified"
          ? []
          : [
              {
                type: "expect_outbound" as const,
                label: "thread/backgroundTerminals/list/child",
                frame: {
                  id: 5,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: INTERRUPT_CHILD_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                label: "thread/backgroundTerminals/list/child",
                frame:
                  command === "unlisted"
                    ? {
                        id: 5,
                        error: {
                          code: -32600,
                          message:
                            "Invalid request: unknown variant `thread/backgroundTerminals/list`",
                        },
                      }
                    : { id: 5, result: { data: [{ processId: "57682" }], nextCursor: null } },
              },
            ]),
        ...(command === "unlisted"
          ? []
          : [
              {
                type: "expect_outbound" as const,
                label: "thread/backgroundTerminals/terminate/child",
                frame: {
                  id: command === "identified" ? 5 : 6,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: INTERRUPT_CHILD_NATIVE_THREAD, processId: "57682" },
                },
              },
              {
                type: "emit_inbound" as const,
                label: "thread/backgroundTerminals/terminate/child",
                frame: { id: command === "identified" ? 5 : 6, result: { terminated: true } },
              },
            ]),
        {
          type: "expect_outbound",
          label: "thread/read",
          frame: {
            id: readId,
            method: "thread/read",
            params: { threadId: INTERRUPT_NATIVE_THREAD, includeTurns: false },
          },
        },
        {
          type: "emit_inbound",
          label: "thread/read",
          frame: {
            id: readId,
            result: {
              thread: {
                id: INTERRUPT_NATIVE_THREAD,
                historyMode: "paginated",
                status: { type: "idle" },
              },
            },
          },
        },
        {
          type: "expect_outbound",
          label: "thread/turns/list",
          frame: {
            id: readId + 1,
            method: "thread/turns/list",
            params: {
              threadId: INTERRUPT_NATIVE_THREAD,
              cursor: null,
              limit: 100,
              sortDirection: "desc",
              itemsView: "summary",
            },
          },
        },
        {
          type: "emit_inbound",
          label: "thread/turns/list",
          frame: {
            id: readId + 1,
            result: {
              data: [{ id: INTERRUPT_NATIVE_TURN, items: [], status: "completed", error: null }],
              nextCursor: null,
            },
          },
        },
        {
          type: "expect_outbound",
          label: "thread/revert",
          frame: {
            id: readId + 2,
            method: "thread/revert",
            params: { threadId: INTERRUPT_NATIVE_THREAD, beforeTurnId: INTERRUPT_NATIVE_TURN },
          },
        },
        {
          type: "emit_inbound",
          label: "thread/revert",
          frame: {
            id: readId + 2,
            result: codexReplayThreadResult({
              nativeThreadId: INTERRUPT_NATIVE_THREAD,
              forkedFromId: null,
            }),
          },
        },
        { type: "runtime_exit", status: "success" },
      ],
    });
  };

  // Codex can leave a command's process id out, and an older Codex cannot list terminals.
  it.effect.each(["identified", "unidentified", "unlisted"] as const)(
    "rolling back a thread stops a subagent still running after its parent turn: %s command",
    (command) =>
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(
          rollbackWithRunningSubagentTranscript(command),
        );
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-rollback-running-subagent"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.threadId === harness.threadId &&
              event.providerTurn.status === "completed",
          ),
        );
        const parentStillWorks = harness.runtime.hasPendingBackgroundWorkForThread!(
          harness.providerThread,
        );
        assert.isTrue(yield* parentStillWorks);
        const rootTurn = codexReplaySourceTurn({
          id: "provider-turn-rollback-running-subagent",
          ordinal: 1,
          nativeId: INTERRUPT_NATIVE_TURN,
          providerThreadId: harness.providerThread.id,
          now,
        });

        yield* harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-rollback-running-subagent"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [rootTurn],
        });

        const childTurnUpdates = harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_CHILD_NATIVE_TURN,
        );
        assert.equal(childTurnUpdates.at(-1)?.providerTurn.status, "interrupted");
        assert.isFalse(yield* parentStillWorks);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  const interruptSubagentTurnAfterStopTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-turn-after-stop",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, -1),
      {
        type: "emit_inbound",
        label: "turn/started/child-after-stop",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child-after-stop",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child-after-stop",
        frame: { id: 7, result: {} },
      },
      {
        type: "emit_inbound",
        label: "thread/goal/updated/root",
        frame: {
          method: "thread/goal/updated",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: null,
            goal: {
              threadId: INTERRUPT_NATIVE_THREAD,
              objective: INTERRUPT_PROMPT,
              status: "paused",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1782622440,
              updatedAt: 1782622450,
            },
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect(
    "keeps reading notifications while interrupting a child turn that starts after Stop",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptSubagentTurnAfterStopTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-turn-after-stop"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
              event.turnItem.status === "running",
          ),
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });
        yield* harness.awaitTerminal(1);

        // The TestClock never reaches the interrupt's timeout, so this arrives only
        // if the reader is free to read the interrupt response and the frame after it.
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.status === "paused",
          ),
        );
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    // regression: #27773 a first-request 429 only notifies the reset-less premium limit
    {
      name: "first-request-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "newer-reset-during-read",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "replacement",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "provider_error",
    },
    {
      name: "late-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "matching-details",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "usage_limit",
    },
    {
      name: "deferred-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    { name: "retry", code: "usageLimitExceeded", notification: true, expectedClass: "usage_limit" },
    // A proxy such as CLIProxyAPI strips the snapshot, so only the error text carries the reset.
    {
      name: "message-reset",
      code: "usageLimitExceeded",
      message:
        "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Nov 11th, 2033 3:37 PM.",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "exhausted-429",
      code: "responseTooManyFailedAttempts",
      errorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "exhausted-500",
      code: "responseTooManyFailedAttempts",
      errorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 500 } },
      notification: false,
      expectedClass: "provider_error",
    },
    ...([false, true] as const).map(
      (notification) =>
        ({
          name: `disconnected-${notification ? "notification" : "completion"}`,
          code: "responseStreamDisconnected",
          errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          notification,
          expectedClass: "transport_error",
        }) as const,
    ),
    {
      name: "connection-failed",
      code: "responseStreamConnectionFailed",
      errorInfo: { responseStreamConnectionFailed: { httpStatusCode: null } },
      notification: false,
      expectedClass: "transport_error",
    },
    {
      name: "http-connection-failed",
      code: "httpConnectionFailed",
      errorInfo: { httpConnectionFailed: { httpStatusCode: null } },
      notification: false,
      expectedClass: "transport_error",
    },
    {
      name: "http-provider-failure",
      code: "httpConnectionFailed",
      errorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
      notification: false,
      expectedClass: "provider_error",
    },
    {
      name: "chatgpt-workspace-limit",
      code: "other",
      details: "subscription_sharing_workplace_individual_usage_limit_exceeded",
      notification: true,
      usedBefore: 100,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_workplace_individual_usage_limit_exceeded",
      expectedMessage: "workspace admin",
    },
    // regression: #25333 ChatGPT sharing limit prose classifies as a usage limit
    {
      name: "chatgpt-sharing-prose-retry",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: CHATGPT_SHARING_LIMIT_MESSAGE,
      notification: true,
      willRetry: true,
      usedBefore: 100,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_usage_limit_exceeded",
      expectedMessage: "Usage settings",
    },
    {
      name: "chatgpt-sharing-prose",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: CHATGPT_SHARING_LIMIT_MESSAGE,
      notification: false,
      resetAfter: true,
      expectedClass: "usage_limit",
      expectedCode: "subscription_sharing_usage_limit_exceeded",
      expectedMessage: "Usage settings",
    },
    {
      name: "invalid-encrypted-history",
      code: "other",
      message: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_encrypted_content",
          message: "Encrypted content could not be decrypted or parsed.",
        },
        headers: { "x-codex-turn-state": "dummy-sensitive" },
        status: 400,
      }),
      notification: true,
      expectedClass: "provider_error",
      expectedCode: "invalid_encrypted_content",
      expectedMessage: "encrypted conversation history",
    },
    {
      name: "terminal-disconnection",
      code: "responseStreamDisconnected",
      notification: false,
      terminalMessage: "Connection lost.",
      terminalErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      expectedClass: "transport_error",
    },
    {
      name: "sharing-code-mention-retry",
      code: "responseStreamDisconnected",
      errorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      message: "Transport unavailable; this is not subscription_sharing_usage_limit_exceeded.",
      notification: true,
      willRetry: true,
      expectedClass: "transport_error",
    },
    ...(
      [
        {
          name: "generic-disconnection",
          status: null,
          terminalMessage: "Connection lost.",
          expectedClass: "transport_error",
        },
        {
          name: "generic-replacement",
          status: null,
          terminalMessage: "A different failure.",
          expectedClass: "provider_error",
        },
        {
          name: "generic-http-status",
          status: 503,
          terminalMessage: "Connection lost.",
          expectedClass: "provider_error",
        },
        {
          name: "generic-truncated-replacement",
          status: null,
          details: `${"Connection lost. ".repeat(300)}Network cause.`,
          terminalMessage: `${"Connection lost. ".repeat(300)}Different cause.`,
          expectedClass: "provider_error",
        },
        {
          name: "generic-terminal-status",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          expectedClass: "provider_error",
        },
        {
          name: "generic-exhaustion",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          completionErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          expectedClass: "transport_error",
        },
        {
          name: "generic-blank-details",
          status: null,
          details: " ",
          terminalMessage: "Provider stopped this request.",
          expectedClass: "transport_error",
        },
        {
          name: "generic-exhaustion-status",
          status: null,
          terminalMessage: "Connection lost.",
          terminalErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } },
          completionErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
          expectedClass: "provider_error",
        },
      ] as const
    ).map((scenario) => ({
      ...scenario,
      code: "responseStreamDisconnected" as const,
      errorInfo: { responseStreamDisconnected: { httpStatusCode: scenario.status } },
      notification: true,
      details: "details" in scenario ? scenario.details : "Connection lost.",
    })),
  ] as const)("classifies Codex terminal failures from $name evidence", (scenario) =>
    Effect.gen(function* () {
      const nativeThreadId = `native-limit-${scenario.name}`;
      const nativeTurnId = `turn-limit-${scenario.name}`;
      const message = "message" in scenario ? scenario.message : "Provider stopped this request.";
      const errorInfo = "errorInfo" in scenario ? scenario.errorInfo : scenario.code;
      const resetAt = "2033-05-19T07:20:00.000Z";
      const snapshot = {
        type: "emit_inbound" as const,
        label: "account/rateLimits/updated",
        frame: {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
            },
          },
        },
      };
      const readsReset =
        scenario.name === "first-request-reset" || scenario.name === "newer-reset-during-read";
      // Usage limits with no known reset read the account before publishing their terminal.
      const readsAccount =
        scenario.expectedClass === "usage_limit" &&
        !("expectedCode" in scenario) &&
        scenario.name !== "deferred-reset";
      const premium = {
        ...snapshot,
        frame: {
          method: "account/rateLimits/updated",
          params: { rateLimits: { limitId: "premium", primary: null, secondary: null } },
        },
      };
      const newerSnapshot = {
        ...snapshot,
        frame: {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt: 2000200000, windowDurationMins: 300 },
            },
          },
        },
      };
      const readRequest = {
        type: "expect_outbound" as const,
        label: "account/rateLimits/read",
        frame: { id: 4, method: "account/rateLimits/read", params: null },
      };
      const transcript = makeCodexReplayTranscript({
        scenario: `codex-limit-${scenario.name}`,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          ...("usedBefore" in scenario
            ? [
                {
                  ...snapshot,
                  frame: {
                    method: "account/rateLimits/updated",
                    params: {
                      rateLimits: {
                        limitId: "codex",
                        primary: {
                          usedPercent: scenario.usedBefore,
                          resetsAt: 2000100000,
                          windowDurationMins: 300,
                        },
                      },
                    },
                  },
                },
              ]
            : []),
          ...(readsReset ? [premium] : []),
          ...(scenario.name === "deferred-reset" ? [snapshot] : []),
          ...(scenario.name === "deferred-reset"
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "item/completed/subAgentActivity-started",
                  frame: {
                    method: "item/completed",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      item: {
                        type: "subAgentActivity",
                        id: "limit-child-spawn",
                        kind: "started",
                        agentThreadId: "native-limit-child",
                        agentPath: "/root/limit_child",
                      },
                    },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: "turn/started/child",
                  frame: {
                    method: "turn/started",
                    params: {
                      threadId: "native-limit-child",
                      turn: makeCodexReplayTurn({
                        id: "limit-child-turn",
                        status: "inProgress",
                      }),
                    },
                  },
                },
              ]
            : []),
          ...(scenario.notification
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "error",
                  frame: {
                    method: "error",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      willRetry:
                        scenario.name === "retry" ||
                        "willRetry" in scenario ||
                        "terminalMessage" in scenario,
                      error: {
                        message,
                        codexErrorInfo: errorInfo,
                        additionalDetails:
                          "details" in scenario
                            ? scenario.details
                            : scenario.name === "matching-details"
                              ? "Detailed provider allowance explanation."
                              : null,
                      },
                    },
                  },
                },
              ]
            : []),
          ...("terminalMessage" in scenario
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "error/terminal",
                  frame: {
                    method: "error",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      willRetry: false,
                      error: {
                        message: scenario.terminalMessage,
                        codexErrorInfo:
                          "terminalErrorInfo" in scenario ? scenario.terminalErrorInfo : "other",
                      },
                    },
                  },
                },
              ]
            : []),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  error: {
                    message:
                      "terminalMessage" in scenario
                        ? scenario.terminalMessage
                        : scenario.name === "replacement"
                          ? "A different failure."
                          : message,
                    ...("terminalMessage" in scenario
                      ? {
                          codexErrorInfo:
                            "completionErrorInfo" in scenario
                              ? scenario.completionErrorInfo
                              : "other",
                        }
                      : scenario.notification &&
                          scenario.name !== "matching-details" &&
                          !("details" in scenario)
                        ? {}
                        : { codexErrorInfo: errorInfo }),
                  },
                },
              },
            },
          },
          ...(readsAccount ? [readRequest] : []),
          ...(scenario.name === "newer-reset-during-read" ? [newerSnapshot] : []),
          ...(readsReset
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: {
                    id: 4,
                    result: {
                      ...premium.frame.params,
                      rateLimitsByLimitId: { codex: snapshot.frame.params.rateLimits },
                    },
                  },
                },
              ]
            : []),
          ...(readsAccount && !readsReset
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: { id: 4, error: { code: -32600, message: "Not signed in." } },
                },
              ]
            : []),
          ...(scenario.name === "late-reset"
            ? [{ ...snapshot, label: "account/rateLimits/updated/late" }]
            : []),
          ...("resetAfter" in scenario ? [snapshot] : []),
          ...(scenario.name === "deferred-reset"
            ? [
                {
                  ...snapshot,
                  frame: {
                    method: "account/rateLimits/updated",
                    params: {
                      rateLimits: {
                        limitId: "codex",
                        primary: {
                          usedPercent: 100,
                          resetsAt: 2000200000,
                          windowDurationMins: 300,
                        },
                      },
                    },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: "turn/completed/child",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: "native-limit-child",
                      turn: makeCodexReplayTurn({
                        id: "limit-child-turn",
                        status: "completed",
                      }),
                    },
                  },
                },
              ]
            : []),
        ],
      });
      const resetReceipt = yield* Deferred.make<void>();
      const snapshotReceipt = yield* Deferred.make<void>();
      const terminalReceipt = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn.terminal"
            ? Deferred.succeed(terminalReceipt, undefined)
            : event.type === "turn_item.updated" &&
                event.turnItem.type === "error" &&
                event.turnItem.failure.resetAt === resetAt
              ? Deferred.succeed(resetReceipt, undefined)
              : Effect.void,
        undefined,
        undefined,
        // The late reset must land after the terminal its failed read released.
        (entry) =>
          entry.label === "account/rateLimits/updated/late"
            ? Deferred.await(terminalReceipt)
            : Effect.void,
        () => Deferred.succeed(snapshotReceipt, undefined),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "Continue.",
          attemptId: RunAttemptId.make(`attempt-limit-${scenario.name}`),
        }),
      );
      yield* harness.firstTerminal;
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.failure.class, scenario.expectedClass);
      assert.notInclude(terminal.failure.message, "dummy-sensitive");
      assert.equal(terminal.threadDisposition, "reusable");
      if (scenario.name === "message-reset")
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(
            DateTime.makeZonedUnsafe(
              { year: 2033, month: 11, day: 11, hour: 15, minute: 38 },
              { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
            ),
          ),
        );
      if (scenario.name === "deferred-reset" || scenario.name === "first-request-reset")
        assert.equal(terminal.failure.resetAt, resetAt);
      if (scenario.name === "newer-reset-during-read")
        assert.equal(terminal.failure.resetAt, "2033-05-20T11:06:40.000Z");
      if (scenario.name === "matching-details")
        assert.equal(terminal.failure.message, "Detailed provider allowance explanation.");
      if ("resetAfter" in scenario) {
        yield* Deferred.await(snapshotReceipt);
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.failure.resetAt != null,
          ),
        );
      }
      if (scenario.name === "late-reset") {
        yield* Deferred.await(resetReceipt);
        const item = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.failure.resetAt === resetAt,
        );
        assert.isDefined(item);
      }
      if (scenario.name === "retry" || "willRetry" in scenario)
        assert.equal(terminal.retry?.attempt, 1);
      if ("expectedCode" in scenario && "expectedMessage" in scenario) {
        assert.equal(terminal.failure.code, scenario.expectedCode);
        assert.include(terminal.failure.message, scenario.expectedMessage);
        assert.equal(terminal.failure.resetAt, null);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  // regression: #17501 Codex 429 retry exhaustion classifies as a usage limit
  it.effect.each([
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 500,
      completionStatus: 429,
      willRetry: false,
      expectedClass: "usage_limit",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: 500,
      willRetry: true,
      expectedClass: "provider_error",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: null,
      willRetry: false,
      expectedClass: "usage_limit",
    },
    {
      code: "responseTooManyFailedAttempts",
      notificationStatus: 429,
      completionStatus: null,
      willRetry: true,
      expectedClass: "usage_limit",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: 503,
      willRetry: false,
      expectedClass: "provider_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: 503,
      completionStatus: null,
      willRetry: false,
      expectedClass: "transport_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: 503,
      willRetry: true,
      expectedClass: "provider_error",
    },
    {
      code: "responseStreamDisconnected",
      notificationStatus: null,
      completionStatus: null,
      willRetry: false,
      expectedClass: "transport_error",
    },
  ] as const)(
    "honors $code completion HTTP status from $notificationStatus to $completionStatus (retry: $willRetry)",
    ({ code, notificationStatus, completionStatus, expectedClass, willRetry }) =>
      Effect.gen(function* () {
        const name = `${code}-${notificationStatus}-${completionStatus}-${willRetry}`;
        const nativeThreadId = `native-exhaustion-status-${name}`;
        const nativeTurnId = `turn-exhaustion-status-${name}`;
        const message = "Provider stopped this request.";
        const additionalDetails = "Detailed notification evidence.";
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-exhaustion-status-${name}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
            {
              type: "emit_inbound",
              label: "error",
              frame: {
                method: "error",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  willRetry,
                  error: {
                    message,
                    codexErrorInfo: {
                      [code]: { httpStatusCode: notificationStatus },
                    },
                    additionalDetails,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                    error: {
                      message,
                      codexErrorInfo: {
                        [code]: { httpStatusCode: completionStatus },
                      },
                    },
                  },
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "Continue.",
            attemptId: RunAttemptId.make(`attempt-exhaustion-status-${name}`),
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.class, expectedClass);
        assert.equal(terminal.failure.code, code);
        assert.equal(terminal.threadDisposition, "reusable");
        const notificationClass =
          code === "responseTooManyFailedAttempts"
            ? notificationStatus === 429
              ? "usage_limit"
              : "provider_error"
            : notificationStatus === null
              ? "transport_error"
              : "provider_error";
        assert.equal(
          terminal.failure.message,
          expectedClass === notificationClass ? additionalDetails : message,
        );
        if (willRetry) assert.equal(terminal.retry?.attempt, 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  // regression: #28032 an unlisted codexErrorInfo dropped the failed turn/completed
  it.effect("fails the turn when Codex reports an error info the schema does not list", () =>
    Effect.gen(function* () {
      const nativeThreadId = "native-unlisted-error-info";
      const nativeTurnId = "turn-unlisted-error-info";
      const message =
        "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.";
      const error = { message, codexErrorInfo: "modelNotFound", additionalDetails: null };
      const usage = {
        totalTokens: 1,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      };
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-unlisted-error-info",
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
          {
            type: "emit_inbound",
            label: "error",
            frame: {
              method: "error",
              params: { threadId: nativeThreadId, turnId: nativeTurnId, willRetry: false, error },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: { ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }), error },
              },
            },
          },
          // Notifications dispatch in order, so this marks turn/completed as handled.
          {
            type: "emit_inbound",
            label: "usage",
            frame: {
              method: "thread/tokenUsage/updated",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "say hi",
          attemptId: RunAttemptId.make("attempt-unlisted-error-info"),
        }),
      );
      yield* harness.until(
        () =>
          harness.terminalEvents().length > 0 ||
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.tokenUsage != null,
          ),
      );
      const terminal = harness.terminalEvents()[0];
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(terminal.failure.message, message);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const FAILED_SCENARIO = "codex-failed-mid-command";
  const FAILED_NATIVE_THREAD = "native-codex-failed-thread";
  const FAILED_NATIVE_TURN = "native-codex-failed-turn";
  const FAILED_COMMAND_ITEM = "exec-codex-failed-command";
  const FAILED_COMMAND = "sleep 30";
  const FAILED_PROMPT = "Run a command that will be abandoned when the turn fails.";

  const failedMidCommandTranscript = makeCodexReplayTranscript({
    scenario: FAILED_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: FAILED_NATIVE_THREAD,
        nativeTurnId: FAILED_NATIVE_TURN,
        prompt: FAILED_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "commandExecution",
              id: FAILED_COMMAND_ITEM,
              command: FAILED_COMMAND,
              cwd: "/workspace",
              processId: "99",
              source: "unifiedExecStartup",
              status: "inProgress",
              commandActions: [{ type: "unknown", command: FAILED_COMMAND }],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
            threadId: FAILED_NATIVE_THREAD,
            turnId: FAILED_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: FAILED_NATIVE_THREAD,
            turn: {
              ...makeCodexReplayTurn({
                id: FAILED_NATIVE_TURN,
                status: "failed",
              }),
              error: { message: "provider failed mid-command" },
            },
          },
        },
      },
    ],
  });

  it.effect("terminalizes running command items before turn.terminal on failed turns", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(failedMidCommandTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-failed-mid-command"),
          text: FAILED_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "failed");

      const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
      const failedCommandIndex = harness.events.findIndex(
        (event, index) =>
          index < terminalIndex &&
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "failed",
      );
      assert.isAtLeast(failedCommandIndex, 0);
      assert.isAbove(
        terminalIndex,
        failedCommandIndex,
        "failed-turn command terminalization must precede turn.terminal",
      );
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const MCP_APP_SCENARIO = "codex-mcp-app-capture";
  const MCP_APP_NATIVE_THREAD = "native-codex-mcp-app-thread";
  const MCP_APP_NATIVE_TURN = "native-codex-mcp-app-turn";
  const MCP_APP_ITEM = "mcp-weather-call";
  const MCP_APP_PROMPT = "Show the weather in Oslo.";
  const MCP_APP_RESOURCE = "ui://weather/dashboard";
  const MCP_APP_HTML = "<!doctype html><html><body><p>Weather</p><script>1</script></body></html>";
  const mcpAppToolItem = (status: "inProgress" | "completed") => ({
    type: "mcpToolCall",
    id: MCP_APP_ITEM,
    server: "weather",
    tool: "get_weather",
    status,
    arguments: { city: "Oslo" },
    mcpAppResourceUri: MCP_APP_RESOURCE,
    ...(status === "completed"
      ? { result: { content: [{ type: "text", text: "Sunny" }], structuredContent: { temp: 21 } } }
      : {}),
  });

  const mcpAppTranscript = makeCodexReplayTranscript({
    scenario: MCP_APP_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: MCP_APP_NATIVE_THREAD,
        nativeTurnId: MCP_APP_NATIVE_TURN,
        prompt: MCP_APP_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/app-tool",
        frame: {
          method: "item/started",
          params: {
            item: mcpAppToolItem("inProgress"),
            threadId: MCP_APP_NATIVE_THREAD,
            turnId: MCP_APP_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/app-tool",
        frame: {
          method: "item/completed",
          params: {
            item: mcpAppToolItem("completed"),
            threadId: MCP_APP_NATIVE_THREAD,
            turnId: MCP_APP_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: MCP_APP_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: MCP_APP_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "mcpServer/resource/read",
        frame: {
          id: 4,
          method: "mcpServer/resource/read",
          params: { threadId: MCP_APP_NATIVE_THREAD, server: "weather", uri: MCP_APP_RESOURCE },
        },
      },
      {
        type: "emit_inbound",
        label: "mcpServer/resource/read",
        frame: {
          id: 4,
          result: {
            contents: [
              {
                uri: MCP_APP_RESOURCE,
                mimeType: "text/html;profile=mcp-app",
                text: MCP_APP_HTML,
                _meta: { ui: { csp: { connectDomains: ["https://api.weather.test"] } } },
              },
            ],
          },
        },
      },
    ],
  });

  const codexReplayThreadResult = (input: {
    readonly nativeThreadId: string;
    readonly forkedFromId: string | null;
  }) => ({
    thread: {
      id: input.nativeThreadId,
      sessionId: input.nativeThreadId,
      forkedFromId: input.forkedFromId,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1782622440,
      updatedAt: 1782622440,
      status: { type: "idle" },
      path: `/tmp/${input.nativeThreadId}.jsonl`,
      cwd: "/workspace",
      cliVersion: "0.144.0",
      source: "vscode",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  });

  it.effect.each([
    { withholdProjectConfig: false, read: "unused" },
    { withholdProjectConfig: true, read: "answered" },
    { withholdProjectConfig: undefined, read: "answered" },
    { withholdProjectConfig: true, read: "refused" },
  ] as const)(
    "loads a thread it has not seen for an MCP read (withhold $withholdProjectConfig, folder $read)",
    ({ withholdProjectConfig, read }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scenario = "mcp-resource-unseen-thread";
          const nativeThreadId = "native-from-before-restart";
          const contents = [{ uri: MCP_APP_RESOURCE, text: MCP_APP_HTML }];
          const resource = { threadId: nativeThreadId, server: "weather", uri: MCP_APP_RESOURCE };
          const projects = yield* codexUntrustedProjects("/saved");
          const expected: Array<{ method: string; params: unknown; result?: unknown }> = [
            { method: "mcpServer/resource/read", params: resource },
            ...(read === "unused"
              ? []
              : [
                  {
                    method: "thread/read",
                    params: { threadId: nativeThreadId, includeTurns: false },
                    ...(read === "refused"
                      ? {}
                      : {
                          result: {
                            thread: {
                              ...codexReplayThreadResult({ nativeThreadId, forkedFromId: null })
                                .thread,
                              cwd: "/saved",
                            },
                          },
                        }),
                  },
                ]),
            ...(read === "refused"
              ? []
              : [
                  {
                    method: "thread/resume",
                    params: {
                      threadId: nativeThreadId,
                      excludeTurns: true,
                      config: {
                        ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                        ...(read === "unused" ? {} : { projects }),
                      },
                    },
                    result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
                  },
                  { method: "mcpServer/resource/read", params: resource, result: { contents } },
                ]),
          ];
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario,
              entries: [
                ...codexReplayPreamble({
                  nativeThreadId: "native-session-thread",
                  nativeTurnId: "unused-turn",
                  prompt: "unused-prompt",
                }).slice(0, 5),
                ...expected.flatMap(({ method, params, result }, index) => [
                  {
                    type: "expect_outbound" as const,
                    label: method,
                    frame: { id: index + 3, method, params },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: method,
                    frame: {
                      id: index + 3,
                      ...(result === undefined
                        ? {
                            error: {
                              code: -32600,
                              message: `thread not found: ${nativeThreadId}`,
                            },
                          }
                        : { result }),
                    },
                  },
                ]),
              ],
            }),
          );
          const outcome = yield* harness.runtime
            .mcpApps!.readResource({
              providerThread: {
                ...harness.providerThread,
                nativeThreadRef: {
                  ...harness.providerThread.nativeThreadRef!,
                  nativeId: nativeThreadId,
                },
              },
              server: "weather",
              uri: MCP_APP_RESOURCE,
              withholdProjectConfig,
            })
            .pipe(Effect.result);
          if (outcome._tag === "Failure") {
            assert.equal(read, "refused");
            assert.include(
              errorCauseChainText(Reflect.get(outcome.failure, "payload")),
              "thread not found",
            );
          } else {
            assert.notEqual(read, "refused");
            assert.deepEqual(outcome.success, { contents });
          }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect.each([
    { folder: "loads", runtimePolicy: CODEX_TEST_RUNTIME_POLICY },
    {
      folder: "withholds",
      runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, withholdProjectConfig: true as const },
    },
  ])(
    "resumes an unloaded thread that $folder its folder's config for an MCP read",
    ({ runtimePolicy }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scenario = "mcp-resource-thread-recovery";
          const nativeThreadId = `native-${scenario}`;
          const preamble = codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "unused-turn",
            prompt: "unused-prompt",
          }).slice(0, 5);

          const untrusted =
            "withholdProjectConfig" in runtimePolicy
              ? yield* codexUntrustedProjects("/workspace")
              : undefined;
          const threadConfig = {
            ...CodexAdapterV2.CODEX_THREAD_CONFIG,
            ...(untrusted === undefined ? {} : { projects: untrusted }),
          };
          const resourceResult = {
            contents: [
              {
                uri: MCP_APP_RESOURCE,
                mimeType: "text/html;profile=mcp-app",
                text: MCP_APP_HTML,
                _meta: { ui: { csp: { connectDomains: ["https://api.weather.test"] } } },
              },
            ],
          };

          const transcript = makeCodexReplayTranscript({
            scenario,
            entries: [
              ...preamble.map((entry) =>
                entry.type === "expect_outbound" && entry.label === "thread/start"
                  ? {
                      ...entry,
                      frame: { id: 2, method: "thread/start", params: { config: threadConfig } },
                    }
                  : entry,
              ),
              {
                type: "expect_outbound",
                label: "initial MCP resource read",
                frame: {
                  id: 3,
                  method: "mcpServer/resource/read",
                  params: {
                    threadId: nativeThreadId,
                    server: "weather",
                    uri: MCP_APP_RESOURCE,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "native thread is unloaded",
                frame: {
                  id: 3,
                  error: {
                    code: -32600,
                    message: `thread not found: ${nativeThreadId}`,
                  },
                },
              },
              {
                type: "expect_outbound",
                label: "resume unloaded native thread",
                frame: {
                  id: 4,
                  method: "thread/resume",
                  params: {
                    threadId: nativeThreadId,
                    excludeTurns: true,
                    config: threadConfig,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "native thread resumed",
                frame: {
                  id: 4,
                  result: {
                    thread: { id: nativeThreadId, updatedAt: 1782622450 },
                  },
                },
              },
              {
                type: "expect_outbound",
                label: "retry MCP resource read",
                frame: {
                  id: 5,
                  method: "mcpServer/resource/read",
                  params: {
                    threadId: nativeThreadId,
                    server: "weather",
                    uri: MCP_APP_RESOURCE,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "MCP resource read succeeds",
                frame: { id: 5, result: resourceResult },
              },
            ],
          });

          const resumeParams: Array<unknown> = [];
          const projects: Array<unknown> = [];
          const configFolders: Array<unknown> = [];
          const harness = yield* makeCodexReplayHarness(
            transcript,
            undefined,
            (method, params) =>
              Effect.sync(() => {
                if (method === "thread/resume") resumeParams.push(params);
                if (method === "config/read") {
                  configFolders.push((params as { readonly cwd?: string }).cwd);
                }
                if (method === "thread/start" || method === "thread/resume") {
                  projects.push((params as { config: Record<string, unknown> }).config["projects"]);
                }
              }),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            runtimePolicy,
          );
          const mcpApps = harness.runtime.mcpApps;
          assert.ok(mcpApps, "Codex runtime should expose MCP apps");

          const result = yield* mcpApps.readResource({
            providerThread: harness.providerThread,
            server: "weather",
            uri: MCP_APP_RESOURCE,
          });

          assert.deepEqual(result, resourceResult);
          assert.deepEqual(projects, [untrusted, untrusted]);
          assert.equal(configFolders[0], untrusted === undefined ? "/workspace" : undefined);
          // The shared app-server session's cwd and model belong to whichever thread opened it.
          // Codex must resume this thread with its own saved cwd, or it loads another
          // project's MCP servers and drops this project's.
          assert.equal(resumeParams.length, 1);
          assert.ok(!Predicate.hasProperty(resumeParams[0], "cwd"), "resume must not send a cwd");
          assert.ok(
            !Predicate.hasProperty(resumeParams[0], "model"),
            "resume must not send a model",
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerAdapterServices,
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
  );

  it.effect("captures an MCP app's resource and holds the turn open until it lands", () =>
    Effect.gen(function* () {
      const appCaptured = yield* Deferred.make<OrchestrationV2TurnItem>();
      const harness = yield* makeCodexReplayHarness(mcpAppTranscript, (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.status === "completed"
          ? Deferred.succeed(appCaptured, event.turnItem)
          : Effect.void,
      );
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-mcp-app"),
          text: MCP_APP_PROMPT,
        }),
      );
      const item = yield* Deferred.await(appCaptured);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");

      const completedRows = harness.events.filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.status === "completed",
      );
      assert.lengthOf(completedRows, 1);

      assert.equal(item.type, "dynamic_tool");
      const output = item.type === "dynamic_tool" ? (item.output as Record<string, unknown>) : {};
      const reference = readMcpAppReference(output[MCP_APP_OUTPUT_KEY]);
      assert.deepEqual(
        { ...reference, attachmentId: undefined },
        {
          attachmentId: undefined,
          server: "weather",
          tool: "get_weather",
          resourceUri: MCP_APP_RESOURCE,
          csp: { connectDomains: ["https://api.weather.test"] },
        },
      );
      assert.deepEqual(output.result, {
        content: [{ type: "text", text: "Sunny" }],
        structuredContent: { temp: 21 },
      });

      const fileSystem = yield* FileSystem.FileSystem;
      const stored = yield* fileSystem.readFileString(
        resolveAttachmentPathById({
          attachmentsDir: harness.serverConfig.attachmentsDir,
          attachmentId: reference!.attachmentId,
        })!,
      );
      assert.include(stored, "connect-src https://api.weather.test");
      assert.isBelow(stored.indexOf("Content-Security-Policy"), stored.indexOf("<script>"));
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const MCP_APP_DEFERRED_RESULT = {
    content: [{ type: "text", text: "An interactive form is being shown to the user." }],
    structuredContent: { status: "awaiting_user_submission" },
  };
  const mcpAppDeferredTranscript = makeCodexReplayTranscript({
    scenario: MCP_APP_SCENARIO,
    entries: mcpAppTranscript.entries.map((entry) =>
      entry.type === "emit_inbound" && entry.label === "item/completed/app-tool"
        ? {
            ...entry,
            frame: {
              method: "item/completed",
              params: {
                item: {
                  ...mcpAppToolItem("inProgress"),
                  status: "failed",
                  result: MCP_APP_DEFERRED_RESULT,
                },
                threadId: MCP_APP_NATIVE_THREAD,
                turnId: MCP_APP_NATIVE_TURN,
                completedAtMs: 1782622441500,
              },
            },
          }
        : entry,
    ),
  });

  it.effect("captures the app of a tool call that defers to its form", () =>
    Effect.gen(function* () {
      const appCaptured = yield* Deferred.make<OrchestrationV2TurnItem>();
      const harness = yield* makeCodexReplayHarness(mcpAppDeferredTranscript, (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.status === "failed"
          ? Deferred.succeed(appCaptured, event.turnItem)
          : Effect.void,
      );
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-mcp-app-deferred"),
          text: MCP_APP_PROMPT,
        }),
      );
      const item = yield* Deferred.await(appCaptured);

      const output = item.type === "dynamic_tool" ? (item.output as Record<string, unknown>) : {};
      assert.equal(readMcpAppReference(output[MCP_APP_OUTPUT_KEY])?.resourceUri, MCP_APP_RESOURCE);
      assert.deepEqual(output.result, { ...MCP_APP_DEFERRED_RESULT, isError: true });
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const ORPHAN_WAIT_SCENARIO = "codex-orphaned-dynamic-tool";
  const ORPHAN_WAIT_NATIVE_THREAD = "native-codex-orphan-wait-thread";
  const ORPHAN_WAIT_NATIVE_TURN = "native-codex-orphan-wait-turn";
  const ORPHAN_WAIT_ITEM = "exec-4669f3bb-78c9-4af1-b44e-daa340d2c538";
  const PERSISTENT_MONITOR_ITEM = "exec-persistent-monitor";
  const COMPLETED_WAIT_ITEM = "exec-completed-wait";
  const ORPHAN_WAIT_PROMPT = "Wait on two nested tasks, then finish.";

  const orphanedDynamicToolTranscript = makeCodexReplayTranscript({
    scenario: ORPHAN_WAIT_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: ORPHAN_WAIT_NATIVE_THREAD,
        nativeTurnId: ORPHAN_WAIT_NATIVE_TURN,
        prompt: ORPHAN_WAIT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/completed-wait",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "mcpToolCall",
              id: COMPLETED_WAIT_ITEM,
              server: "t3-code",
              tool: "t3_thread_wait",
              status: "inProgress",
              arguments: { threadId: "thread:completed-wait", timeoutMs: 30000 },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/completed-wait",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "mcpToolCall",
              id: COMPLETED_WAIT_ITEM,
              server: "t3-code",
              tool: "t3_thread_wait",
              status: "completed",
              arguments: { threadId: "thread:completed-wait", timeoutMs: 30000 },
              result: { content: [{ type: "text", text: "idle" }] },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/orphan-wait",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "mcpToolCall",
              id: ORPHAN_WAIT_ITEM,
              server: "t3-code",
              tool: "t3_thread_wait",
              status: "inProgress",
              arguments: {
                threadId:
                  "thread:delegated-task:command%3Amcp%3Aaafffab1-e811-458a-ae83-558e542c61ff%3Adelegate-task%3Areview-mobile-reconnect-opus-20260815",
                timeoutMs: 30000,
              },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            startedAtMs: 1782622442500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/persistent-monitor",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "dynamicToolCall",
              id: PERSISTENT_MONITOR_ITEM,
              namespace: "grok",
              tool: "monitor",
              status: "inProgress",
              arguments: { persistent: true, command: "tail -f" },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            startedAtMs: 1782622443500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: ORPHAN_WAIT_NATIVE_TURN,
              status: "completed",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/persistent-monitor",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "dynamicToolCall",
              id: PERSISTENT_MONITOR_ITEM,
              namespace: "grok",
              tool: "monitor",
              status: "completed",
              arguments: { persistent: true, command: "tail -f" },
              result: { content: [{ type: "text", text: "stopped" }] },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            completedAtMs: 1782622473500,
          },
        },
      },
    ],
  });

  it.effect(
    "terminalizes leftover nonpersistent dynamic tools when a completed turn never closes them",
    () =>
      Effect.gen(function* () {
        const monitorCompleted = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(orphanedDynamicToolTranscript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM &&
          event.turnItem.status === "completed"
            ? Deferred.succeed(monitorCompleted, undefined)
            : Effect.void,
        );
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-orphan-wait"),
            text: ORPHAN_WAIT_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");

        const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
        const cancelledWait = harness.events.find(
          (event, index) =>
            index < terminalIndex &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === ORPHAN_WAIT_ITEM &&
            event.turnItem.status === "cancelled",
        );
        assert.isDefined(cancelledWait);
        assert.isAbove(
          terminalIndex,
          harness.events.indexOf(cancelledWait!),
          "orphaned wait terminalization must precede turn.terminal",
        );

        const completedWaitStatuses = new Set(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === COMPLETED_WAIT_ITEM
              ? [event.turnItem.status]
              : [],
          ),
        );
        assert.isTrue(
          completedWaitStatuses.has("completed"),
          "the wait that received item/completed must stay completed",
        );
        assert.isFalse(
          completedWaitStatuses.has("cancelled"),
          "a completed wait must not be rewritten as cancelled",
        );

        const persistentMonitorStatuses = new Set(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM
              ? [event.turnItem.status]
              : [],
          ),
        );
        assert.isTrue(persistentMonitorStatuses.has("running"));
        assert.isFalse(
          persistentMonitorStatuses.has("cancelled"),
          "persistent monitors must remain running after the root turn completes",
        );
        assert.isTrue(
          yield* harness.hasPendingBackgroundWork,
          "persistent dynamic tools must keep the session residency pin until they complete",
        );

        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(monitorCompleted);
        const lateMonitorUpdateIndex = harness.events.findIndex(
          (event, index) =>
            index > terminalIndex &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM &&
            event.turnItem.status === "completed",
        );
        assert.isAbove(
          lateMonitorUpdateIndex,
          terminalIndex,
          "persistent tool completion must follow turn.terminal",
        );
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  const RESUME_SCENARIO = "codex-resume-subagent";
  const RESUME_NATIVE_THREAD = "native-codex-resume-thread";
  const RESUME_NATIVE_TURN = "native-codex-resume-root-turn";
  const RESUME_CHILD_THREAD = "native-codex-resume-child-thread";
  const RESUME_CHILD_TURN_1 = "native-codex-resume-child-turn-1";
  const RESUME_CHILD_TURN_2 = "native-codex-resume-child-turn-2";
  const RESUME_PROMPT = "Spawn a sub-agent, nudge it, and reply NUDGED.";

  const childAgentMessage = (input: {
    readonly id: string;
    readonly text: string;
    readonly turnId: string;
    readonly completedAtMs: number;
    readonly afterMs?: number;
    readonly omitPhase?: boolean;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `item/completed/${input.id}`,
    ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: input.id,
          text: input.text,
          ...(input.omitPhase ? {} : { phase: "final_answer" as const }),
          memoryCitation: null,
        },
        threadId: RESUME_CHILD_THREAD,
        turnId: input.turnId,
        completedAtMs: input.completedAtMs,
      },
    },
  });

  const childTurnStarted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/started/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/started",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: {
          ...makeCodexReplayTurn({ id: turnId, status: "inProgress" }),
          startedAt: turnId === RESUME_CHILD_TURN_2 ? 1782622470 : 1782622440,
        },
      },
    },
  });

  const childTurnCompleted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/completed/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
      },
    },
  });

  const resumeSubagentTranscript = makeCodexReplayTranscript({
    scenario: RESUME_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: RESUME_NATIVE_TURN,
        prompt: RESUME_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-resume-spawn",
              kind: "started",
              agentThreadId: RESUME_CHILD_THREAD,
              agentPath: "/root/resume_agent",
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_1),
      childAgentMessage({
        id: "child-first-answer",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442000,
      }),
      childAgentMessage({
        id: "child-first-answer-empty",
        text: "",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442001,
        omitPhase: true,
      }),
      childAgentMessage({
        id: "child-first-answer-duplicate",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442002,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_1, 100),
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-resume",
              text: "NUDGED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622443000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: RESUME_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_2, 30_000),
      childAgentMessage({
        id: "child-resume-answer",
        text: "CODEX_RESUME_DONE",
        turnId: RESUME_CHILD_TURN_2,
        completedAtMs: 1782622480000,
        afterMs: 30_000,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_2),
    ],
  });

  it.effect("wakes the parent when a native child finishes after the parent's turn", () =>
    Effect.gen(function* () {
      const entries = resumeSubagentTranscript.entries;
      const labelIndex = (label: string) =>
        entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
      const rootCompleted = labelIndex("turn/completed/root");
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
            ...entries.slice(rootCompleted - 1, rootCompleted + 1),
            childAgentMessage({
              id: "child-late-answer",
              text: "NATIVE_CHILD_16900_DONE",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
              afterMs: 60_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("60 seconds");
      yield* harness.until(
        () => harness.subagentUpdates().at(-1)?.subagent.result === "NATIVE_CHILD_16900_DONE",
      );
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "NATIVE_CHILD_16900_DONE");
      assert.equal(harness.continuationRequests[0]?.delivery, "message_text");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("ends both nodes before an interrupted child's turn can close the stream", () =>
    Effect.gen(function* () {
      const { spawned, rootFinished } = lateChildPrefix();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned,
            ...rootFinished,
            {
              type: "emit_inbound",
              label: "child interrupted",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "worker-interrupted",
                    kind: "interrupted",
                    agentThreadId: RESUME_CHILD_THREAD,
                    agentPath: "/root/resume_agent",
                  },
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  completedAtMs: 1782622444000,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "child turn interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-child-interrupted"),
          text: RESUME_PROMPT,
        }),
      );
      const turnEnd = () =>
        harness.events.findIndex(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
        );
      yield* harness.until(() => turnEnd() !== -1);
      const terminal = harness.events[turnEnd()];
      assert(terminal?.type === "provider_turn.updated");
      const task = harness
        .subagentUpdates()
        .find((event) => event.subagent.status === "interrupted");
      assert.sameMembers(
        [
          ...new Set(
            harness.events
              .slice(0, turnEnd())
              .flatMap((event) =>
                event.type === "node.updated" && event.node.status === "interrupted"
                  ? [event.node.id]
                  : [],
              ),
          ),
        ],
        [task!.subagent.id, terminal.providerTurn.nodeId],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  const lateChildPrefix = () => {
    const entries = resumeSubagentTranscript.entries;
    const labelIndex = (label: string) =>
      entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
    const rootCompleted = labelIndex("turn/completed/root");
    return {
      spawned: entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
      rootFinished: entries.slice(rootCompleted - 1, rootCompleted + 1),
    };
  };

  it.effect.each(["completed", "failed", "interrupted", "starting", "replied-last"] as const)(
    "handles a late native child after the capacity retry %s",
    (parentStatus) =>
      Effect.gen(function* () {
        const retriedTurnId = "native-capacity-recovered-parent";
        const retrying = yield* Deferred.make<void>();
        const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...lateChildPrefix().spawned,
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: {
                  ...makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "failed" }),
                  error: {
                    message: "Selected model is at capacity.",
                    codexErrorInfo: "serverOverloaded",
                  },
                },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: {
              id: 4,
              method: "turn/start",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                input: [],
                cwd: "/workspace",
                model: "gpt-5.4",
                approvalPolicy: "never",
                approvalsReviewer: "user",
                sandboxPolicy: { type: "dangerFullAccess" },
                summary: "auto",
                collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
              },
            },
          },
          ...(parentStatus === "starting" ? [childTurnCompleted(RESUME_CHILD_TURN_1)] : []),
          {
            type: "emit_inbound",
            frame: {
              id: 4,
              result: {
                turn: makeCodexReplayTurn({ id: retriedTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              method: "turn/started",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: makeCodexReplayTurn({ id: retriedTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turn: {
                  ...makeCodexReplayTurn({
                    id: retriedTurnId,
                    status:
                      parentStatus === "starting" || parentStatus === "replied-last"
                        ? "completed"
                        : parentStatus,
                  }),
                  error:
                    parentStatus === "failed"
                      ? { message: "Recovery failed.", codexErrorInfo: "internalServerError" }
                      : null,
                },
              },
            },
          },
          childAgentMessage({
            id: "child-after-capacity",
            text: "CAPACITY_CHILD_DONE",
            turnId: RESUME_CHILD_TURN_1,
            completedAtMs: 1782622480000,
            afterMs: 60_000,
          }),
          childTurnCompleted(RESUME_CHILD_TURN_1),
        ];
        if (parentStatus === "replied-last") {
          entries.push(...entries.splice(lateChildPrefix().spawned.length + 2, 1));
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "capacity-late-child", entries }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running"
              ? Deferred.succeed(retrying, undefined)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("capacity-late-child"),
            text: RESUME_PROMPT,
          }),
        );
        yield* Deferred.await(retrying);
        yield* TestClock.adjust("2 seconds");
        if (parentStatus === "interrupted") assert.isEmpty(harness.terminalEvents());
        else {
          yield* harness.awaitTerminal(1);
          const terminal = harness.terminalEvents()[0];
          if (terminal?.status === "failed") assert.isTrue(terminal.childTurnsContinue);
        }
        yield* TestClock.adjust("60 seconds");
        yield* harness.until(
          () => harness.subagentUpdates().at(-1)?.subagent.status === "completed",
        );
        yield* harness.awaitTerminal(1);
        assert.lengthOf(
          harness.continuationRequests,
          parentStatus === "completed" || parentStatus === "replied-last" ? 1 : 0,
        );
        if (parentStatus === "completed" || parentStatus === "replied-last")
          assert.include(harness.continuationRequests[0]?.detail, "CAPACITY_CHILD_DONE");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("stops native children while a capacity retry prepares, without starting it", () =>
    Effect.gen(function* () {
      const retrying = yield* Deferred.make<void>();
      const starting = yield* Deferred.make<void>();
      const interrupts: unknown[] = [];
      let starts = 0;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "capacity-preparing-stop-child",
          entries: [
            ...lateChildPrefix().spawned,
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: {
                    ...makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "failed" }),
                    error: { message: "At capacity", codexErrorInfo: "serverOverloaded" },
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: RESUME_CHILD_THREAD, turnId: RESUME_CHILD_TURN_1 },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "running"
            ? Deferred.succeed(retrying, undefined)
            : Effect.void,
        (method, params) =>
          Effect.gen(function* () {
            if (method === "turn/interrupt") interrupts.push(params);
            if (method === "turn/start") starts++;
            if (method === "config/read" && starts === 1) {
              yield* Deferred.succeed(starting, undefined);
              return yield* Effect.never;
            }
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("capacity-preparing-stop-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* Deferred.await(retrying);
      const root = harness.events.find((event) => event.type === "provider_turn.updated");
      assert.equal(root?.type, "provider_turn.updated");
      if (root?.type !== "provider_turn.updated") return;
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(starting);
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: root.providerTurn.id,
      });
      assert.equal(starts, 1);
      assert.lengthOf(interrupts, 1);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("names a late child spawned without a prompt in its wake", () =>
    Effect.gen(function* () {
      const { spawned, rootFinished } = lateChildPrefix();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned.map((entry) =>
              entry.type === "emit_inbound" &&
              entry.label === "item/completed/subAgentActivity-started"
                ? {
                    ...entry,
                    frame: {
                      method: "item/completed",
                      params: {
                        item: {
                          type: "collabAgentToolCall",
                          id: "call-codex-resume-spawn",
                          tool: "spawnAgent",
                          status: "completed",
                          senderThreadId: RESUME_NATIVE_THREAD,
                          receiverThreadIds: [RESUME_CHILD_THREAD],
                          agentsStates: {},
                        },
                        threadId: RESUME_NATIVE_THREAD,
                        turnId: RESUME_NATIVE_TURN,
                        completedAtMs: 1782622441000,
                      },
                    },
                  }
                : entry,
            ),
            ...rootFinished,
            childAgentMessage({
              id: "child-late-answer",
              text: "UNPROMPTED_CHILD_DONE",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
              afterMs: 60_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-unprompted-child"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      yield* TestClock.adjust("60 seconds");
      yield* harness.until(() => harness.continuationRequests.length > 0);
      const subagent = harness.subagentUpdates().at(-1)?.subagent;
      assert.equal(subagent?.prompt, "");
      assert.equal(
        harness.continuationRequests[0]?.detail,
        `Subagent completed: ${subagent?.id}\n\nResult:\nUNPROMPTED_CHILD_DONE`,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("wakes the root only when its direct child finishes, not a grandchild", () =>
    Effect.gen(function* () {
      const grandchildThread = "native-codex-resume-grandchild-thread";
      const grandchildTurn = "native-codex-resume-grandchild-turn";
      const { spawned, rootFinished } = lateChildPrefix();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned,
            {
              type: "emit_inbound",
              label: "item/completed/grandchild-spawn",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "call-codex-grandchild-spawn",
                    kind: "started",
                    agentThreadId: grandchildThread,
                    agentPath: "/root/resume_agent/grandchild",
                  },
                  threadId: RESUME_CHILD_THREAD,
                  turnId: RESUME_CHILD_TURN_1,
                  completedAtMs: 1782622441500,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/started/grandchild",
              frame: {
                method: "turn/started",
                params: {
                  threadId: grandchildThread,
                  turn: makeCodexReplayTurn({ id: grandchildTurn, status: "inProgress" }),
                },
              },
            },
            ...rootFinished,
            {
              type: "emit_inbound",
              label: "item/completed/grandchild-answer",
              afterMs: 30_000,
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "agentMessage",
                    id: "grandchild-answer",
                    text: "GRANDCHILD_DONE",
                    phase: "final_answer",
                    memoryCitation: null,
                  },
                  threadId: grandchildThread,
                  turnId: grandchildTurn,
                  completedAtMs: 1782622470000,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed/grandchild",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: grandchildThread,
                  turn: makeCodexReplayTurn({ id: grandchildTurn, status: "completed" }),
                },
              },
            },
            childAgentMessage({
              id: "child-late-answer",
              text: "CHILD_AFTER_GRANDCHILD",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622500000,
              afterMs: 30_000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
          ],
        }),
      );

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-grandchild"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() =>
        harness.subagentUpdates().some((event) => event.subagent.result === "GRANDCHILD_DONE"),
      );
      assert.lengthOf(harness.continuationRequests, 0);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => harness.continuationRequests.length > 0);
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "CHILD_AFTER_GRANDCHILD");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("leaves a late child's result to the root's next turn when one is running", () =>
    Effect.gen(function* () {
      const secondPrompt = "Wait for the sub-agent.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const { spawned, rootFinished } = lateChildPrefix();
      // Reuse the preamble's turn/start exchange under the session's next request id.
      const secondTurnStart = codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: secondTurn,
        prompt: secondPrompt,
      })
        .slice(-3)
        .map((entry) =>
          entry.type !== "runtime_exit" &&
          typeof entry.frame === "object" &&
          entry.frame !== null &&
          "id" in entry.frame
            ? { ...entry, frame: { ...entry.frame, id: 4 } }
            : entry,
        );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned,
            ...rootFinished,
            ...secondTurnStart,
            childAgentMessage({
              id: "child-late-answer",
              text: "CHILD_DURING_SECOND_TURN",
              turnId: RESUME_CHILD_TURN_1,
              completedAtMs: 1782622480000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              label: "turn/completed/root-2",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: makeCodexReplayTurn({ id: secondTurn, status: "completed" }),
                },
              },
            },
          ],
        }),
      );

      const turnInput = (index: number, text: string) =>
        Effect.gen(function* () {
          return {
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`attempt-codex-active-root-${index}`),
              text,
            }),
            runOrdinal: index,
            providerTurnOrdinal: index,
          };
        });
      yield* harness.runtime.startTurn(yield* turnInput(1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      yield* harness.runtime.startTurn(yield* turnInput(2, secondPrompt));
      yield* harness.awaitTerminal(2);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.result, "CHILD_DURING_SECOND_TURN");
      assert.lengthOf(harness.continuationRequests, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["model/rerouted"] as const)(
    "keeps %s child metadata when an older lookup finishes later",
    (method) =>
      Effect.gen(function* () {
        const releaseMetadata = yield* Deferred.make<void>();
        const observed = yield* Deferred.make<void>();
        const model = "gpt-5.6-sol";
        const notification: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          frame: {
            method,
            params: {
              threadId: RESUME_CHILD_THREAD,
              turnId: RESUME_CHILD_TURN_1,
              fromModel: "gpt-6-astra",
              toModel: model,
              reason: "highRiskCyberActivity",
            },
          },
        };
        const initialSettings: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          frame: {
            method: "thread/settings/updated",
            params: {
              threadId: RESUME_CHILD_THREAD,
              threadSettings: {
                model: "gpt-6-astra",
                effort: "low",
                serviceTier: "ultrafast",
                modelProvider: "openai",
                cwd: "/workspace",
                approvalPolicy: "never",
                approvalsReviewer: "auto_review",
                collaborationMode: { mode: "default", settings: { model: "gpt-6-astra" } },
                sandboxPolicy: { type: "dangerFullAccess" },
              },
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          {
            ...resumeSubagentTranscript,
            entries: resumeSubagentTranscript.entries.flatMap((entry) =>
              entry.type === "emit_inbound" && entry.label === "turn/completed/root"
                ? [entry, initialSettings, notification]
                : [entry],
            ),
          },
          (event) =>
            event.type === "subagent.updated" && event.subagent.model === model
              ? Deferred.succeed(observed, undefined)
              : Effect.void,
          undefined,
          (threadId) =>
            Deferred.await(releaseMetadata).pipe(
              Effect.as({ thread: { id: threadId }, model: "gpt-6-astra" }),
            ),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-child-model-update"),
            text: RESUME_PROMPT,
          }),
        );
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(observed);
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
        yield* Deferred.succeed(releaseMetadata, undefined);
        yield* TestClock.adjust("30 seconds");
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.model, model);
        assert.deepEqual(harness.subagentUpdates().at(-1)?.subagent.modelSelection?.options, [
          { id: "reasoningEffort", value: "low" },
          { id: "serviceTier", value: "ultrafast" },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("keeps the shared Windows job alive for a finished sub-agent's shell worker", () =>
    Effect.gen(function* () {
      const workers = yield* Ref.make<ReadonlyArray<string>>([]);
      const completed = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-windows-subagent-worker",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: RESUME_NATIVE_THREAD,
              nativeTurnId: RESUME_NATIVE_TURN,
              prompt: RESUME_PROMPT,
            }),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "collabAgentToolCall",
                    id: "call-codex-worker-spawn",
                    tool: "spawnAgent",
                    status: "completed",
                    senderThreadId: RESUME_NATIVE_THREAD,
                    receiverThreadIds: [RESUME_CHILD_THREAD],
                    agentsStates: {
                      [RESUME_CHILD_THREAD]: { status: "completed", message: "finished" },
                    },
                  },
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  completedAtMs: 1782622441000,
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "subagent.updated" && event.subagent.status === "completed"
            ? Deferred.succeed(completed, undefined)
            : Effect.void,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { windowsShellThreads: Ref.get(workers) },
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-worker-subagent"),
          text: RESUME_PROMPT,
        }),
      );
      yield* Deferred.await(completed);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      yield* Ref.set(workers, [RESUME_CHILD_THREAD]);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each(["activity", "activity with model", "spawn", "activity then spawn"] as const)(
    "creates a child from %s without the parent's effort",
    (source) =>
      Effect.gen(function* () {
        const created = yield* Deferred.make<OrchestrationV2AppThread>();
        const completed = yield* Deferred.make<OrchestrationV2Subagent>();
        const activity = {
          type: "subAgentActivity",
          id: "call-codex-resume-spawn",
          kind: "started",
          agentThreadId: RESUME_CHILD_THREAD,
          agentPath: "/root/resume_agent",
        };
        const spawn = {
          type: "collabAgentToolCall",
          id: "call-codex-resume-spawn",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: RESUME_NATIVE_THREAD,
          receiverThreadIds: [RESUME_CHILD_THREAD],
          model: "gpt-5.4",
          reasoningEffort: "high",
          agentsStates: { [RESUME_CHILD_THREAD]: { status: "completed", message: "finished" } },
        };
        const items =
          source === "activity"
            ? [activity]
            : source === "activity with model"
              ? [{ ...activity, model: "gpt-6-astra", reasoningEffort: "medium" }]
              : source === "spawn"
                ? [spawn]
                : [activity, spawn];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
                effort: "low",
              }),
              ...items.map((item) => ({
                type: "emit_inbound" as const,
                frame: {
                  method: "item/completed",
                  params: {
                    item,
                    threadId: RESUME_NATIVE_THREAD,
                    turnId: RESUME_NATIVE_TURN,
                    completedAtMs: 1782622441000,
                  },
                },
              })),
            ],
          }),
          (event) =>
            event.type === "app_thread.created"
              ? Deferred.succeed(created, event.appThread)
              : event.type === "subagent.updated" && event.subagent.status === "completed"
                ? Deferred.succeed(completed, event.subagent)
                : Effect.void,
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-child-effort"),
            text: RESUME_PROMPT,
          }),
          modelSelection: {
            ...CODEX_TEST_MODEL_SELECTION,
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        });
        const child = yield* Deferred.await(created);
        assert.equal(
          child.modelSelection.options?.find(({ id }) => id === "reasoningEffort")?.value,
          source === "spawn" ? "high" : source === "activity with model" ? "medium" : undefined,
        );
        if (source === "activity with model") {
          assert.equal(child.modelSelection.model, "gpt-6-astra");
        }
        if (source === "spawn" || source === "activity then spawn") {
          const task = yield* Deferred.await(completed);
          assert.equal(
            task.modelSelection?.options?.find(({ id }) => id === "reasoningEffort")?.value,
            "high",
          );
          assert.lengthOf(
            harness.events.filter((event) => event.type === "app_thread.created"),
            1,
          );
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("preserves a subagent result across a trailing empty final and resume", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(resumeSubagentTranscript);
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-codex-resume"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.subagentUpdates().some((event) => event.subagent.result === "CODEX_FIRST_DONE"),
      );
      assert.lengthOf(
        harness.subagentUpdates().filter((event) => event.subagent.result === "CODEX_FIRST_DONE"),
        1,
      );
      yield* TestClock.adjust("100 millis");
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      const settledUpdates = harness.subagentUpdates();
      const firstCompletion = settledUpdates[settledUpdates.length - 1];
      assert.equal(firstCompletion?.subagent.status, "completed");
      assert.equal(firstCompletion?.subagent.result, "CODEX_FIRST_DONE");
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      const settledUpdateCount = settledUpdates.length;

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => harness.subagentUpdates().length > settledUpdateCount);
      const reopened = harness.subagentUpdates()[settledUpdateCount];
      assert.equal(reopened?.subagent.status, "running");
      assert.equal(DateTime.toEpochMillis(reopened!.subagent.startedAt!), 1782622470000);
      assert.isNull(reopened!.subagent.completedAt);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);

      yield* TestClock.adjust("30 seconds");
      yield* harness.until(() => {
        const updates = harness.subagentUpdates();
        const latest = updates[updates.length - 1];
        return (
          latest !== undefined &&
          latest.subagent.status === "completed" &&
          latest.subagent.result === "CODEX_RESUME_DONE"
        );
      });
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.terminalEvents(), 1);
      // The first child turn finished inside the root turn; only the resume wakes it.
      assert.lengthOf(harness.continuationRequests, 1);
      assert.include(harness.continuationRequests[0]?.detail, "CODEX_RESUME_DONE");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("does not register the root as a child when a child messages it", () =>
    Effect.gen(function* () {
      const entries = resumeSubagentTranscript.entries;
      const childStarted = entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" && entry.label === `turn/started/${RESUME_CHILD_TURN_1}`,
      );
      const rootEnd = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-child-messages-root",
          entries: [
            ...entries.slice(0, childStarted + 1),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "call-codex-child-messages-root",
                    kind: "interacted",
                    agentThreadId: RESUME_NATIVE_THREAD,
                    agentPath: "/root",
                  },
                  threadId: RESUME_CHILD_THREAD,
                  turnId: RESUME_CHILD_TURN_1,
                  completedAtMs: 1782622441500,
                },
              },
            },
            childTurnCompleted(RESUME_CHILD_TURN_1),
            entries[rootEnd]!,
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-child-messages-root"),
          text: RESUME_PROMPT,
        }),
      );
      yield* TestClock.adjust("100 millis");
      yield* harness.awaitTerminal(1);

      assert.lengthOf(
        harness.events.filter((event) => event.type === "app_thread.created"),
        1,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("keeps tracking an existing child resumed on a fresh adapter session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-existing-child-after-restart";
        const childMessage = (
          events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          childThreadId: string | null | undefined,
          text: string,
        ) =>
          events.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.threadId === childThreadId &&
              event.message.text === text,
          );
        const rootEnd = resumeSubagentTranscript.entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        const earlier = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: resumeSubagentTranscript.entries.slice(0, rootEnd + 1),
          }),
        );
        yield* earlier.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: earlier.threadId,
            providerThread: earlier.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-before-restart"),
            text: RESUME_PROMPT,
          }),
        );
        yield* TestClock.adjust("100 millis");
        yield* earlier.awaitTerminal(1);
        const childThreadId = earlier.subagentUpdates().at(-1)?.subagent.childThreadId;
        assert.isTrue(childMessage(earlier.events, childThreadId, "CODEX_FIRST_DONE"));

        // A fresh harness stands in for the restarted server: the parent nudges the
        // child it spawned in the earlier session, and the child runs a new turn.
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
              }),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    item: {
                      type: "subAgentActivity",
                      id: "call-codex-followup-after-restart",
                      kind: "interacted",
                      agentThreadId: RESUME_CHILD_THREAD,
                      agentPath: "/root/resume_agent",
                    },
                    threadId: RESUME_NATIVE_THREAD,
                    turnId: RESUME_NATIVE_TURN,
                    completedAtMs: 1782622460000,
                  },
                },
              },
              childTurnStarted(RESUME_CHILD_TURN_2),
              childAgentMessage({
                id: "child-answer-after-restart",
                text: "CODEX_AFTER_RESTART",
                turnId: RESUME_CHILD_TURN_2,
                completedAtMs: 1782622480000,
              }),
              childTurnCompleted(RESUME_CHILD_TURN_2),
              resumeSubagentTranscript.entries[rootEnd]!,
            ],
          }),
        );
        const childProviderThreadId = earlier.events.find(
          (event) => event.type === "provider_turn.updated" && event.threadId === childThreadId,
        );
        assert.equal(
          childProviderThreadId?.type === "provider_turn.updated"
            ? childProviderThreadId.providerTurn.ordinal
            : undefined,
          1,
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-after-restart"),
            text: RESUME_PROMPT,
          }),
          // The child's turn from before the restart is stored with ordinal 1.
          readLatestProviderTurnOrdinal: (turn) =>
            Effect.succeed(
              childProviderThreadId?.type === "provider_turn.updated" &&
                turn.threadId === childThreadId &&
                turn.providerThreadId === childProviderThreadId.providerTurn.providerThreadId
                ? 1
                : 0,
            ),
        });
        yield* TestClock.adjust("100 millis");
        yield* harness.awaitTerminal(1);

        assert.isTrue(childMessage(harness.events, childThreadId, "CODEX_AFTER_RESTART"));
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.threadId === childThreadId
              ? [event.providerTurn.ordinal]
              : [],
          ),
          [2, 2],
        );
        // The existing child thread keeps its stored title.
        assert.isTrue(
          harness.events.some(
            (event) =>
              event.type === "app_thread.created" &&
              event.appThread.id === childThreadId &&
              event.createOnly === true,
          ),
        );
        assert.isTrue(
          harness
            .subagentUpdates()
            .some(
              (event) =>
                event.subagent.childThreadId === childThreadId &&
                event.subagent.status === "running",
            ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

  // A fresh harness has never seen this child, like a server that restarted.
  const messageExistingChild = (
    phase: "started" | "completed",
    id = "message-after-restart",
  ): CodexReplay.CodexAppServerReplayEntry => {
    const params = {
      item: {
        type: "subAgentActivity" as const,
        id,
        kind: "interacted" as const,
        agentThreadId: RESUME_CHILD_THREAD,
        agentPath: "/root/resume_agent",
      },
      threadId: RESUME_NATIVE_THREAD,
      turnId: RESUME_NATIVE_TURN,
    };
    return {
      type: "emit_inbound",
      frame:
        phase === "started"
          ? { method: "item/started", params: { ...params, startedAtMs: 1782622460000 } }
          : { method: "item/completed", params: { ...params, completedAtMs: 1782622460001 } },
    };
  };
  const rootTurnEnded = (
    status: "completed" | "interrupted",
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_NATIVE_THREAD,
        turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status }),
      },
    },
  });
  const messagedChildHarness = Effect.fn("messagedChildHarness")(function* (
    entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
    onRequest?: (method: string, params: unknown) => Effect.Effect<void>,
  ) {
    const harness = yield* makeCodexReplayHarness(
      makeCodexReplayTranscript({
        scenario: "codex-message-existing-child",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId: RESUME_NATIVE_THREAD,
            nativeTurnId: RESUME_NATIVE_TURN,
            prompt: RESUME_PROMPT,
          }),
          ...entries,
        ],
      }),
      undefined,
      onRequest,
    );
    yield* harness.runtime.startTurn(
      makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-message-existing-child"),
        text: RESUME_PROMPT,
      }),
    );
    yield* TestClock.adjust("100 millis");
    yield* harness.awaitTerminal(1);
    return harness;
  });
  const layerMessagedChildTest = Layer.mergeAll(
    IdAllocator.layer,
    layerAdapterServices,
    NodeServices.layer,
    NodeCrypto.layer,
  );

  it.effect("does not leave a finished child running when a fresh session only messages it", () =>
    Effect.gen(function* () {
      const harness = yield* messagedChildHarness([
        messageExistingChild("started"),
        messageExistingChild("completed"),
        rootTurnEnded("completed"),
      ]);
      assert.lengthOf(harness.subagentUpdates(), 0);
      assert.isFalse(harness.events.some((event) => event.type === "app_thread.created"));
    }).pipe(Effect.scoped, Effect.provide(layerMessagedChildTest)),
  );

  it.effect("registers a messaged child once, however often it is messaged", () =>
    Effect.gen(function* () {
      const harness = yield* messagedChildHarness([
        messageExistingChild("started"),
        messageExistingChild("completed"),
        childTurnStarted(RESUME_CHILD_TURN_2),
        messageExistingChild("started", "second-message"),
        messageExistingChild("completed", "second-message"),
        childTurnCompleted(RESUME_CHILD_TURN_2),
        rootTurnEnded("completed"),
      ]);
      assert.lengthOf(
        harness.events.filter((event) => event.type === "app_thread.created"),
        1,
      );
      assert.lengthOf(new Set(harness.subagentUpdates().map((event) => event.subagent.id)), 1);
      const childThreadId = harness.subagentUpdates().at(-1)?.subagent.childThreadId;
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.threadId === childThreadId
            ? [event.providerTurn.status]
            : [],
        ),
        ["running", "completed"],
      );
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerMessagedChildTest)),
  );

  it.effect("interrupts a messaged child that wakes after Stop without recording it", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<unknown>();
      const harness = yield* messagedChildHarness(
        [
          messageExistingChild("started"),
          rootTurnEnded("interrupted"),
          childTurnStarted(RESUME_CHILD_TURN_2),
          {
            type: "expect_outbound",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: RESUME_CHILD_THREAD, turnId: RESUME_CHILD_TURN_2 },
            },
          },
          { type: "emit_inbound", frame: { id: 4, result: {} } },
        ],
        (method, params) =>
          method === "turn/interrupt"
            ? Deferred.succeed(interrupted, params).pipe(Effect.asVoid)
            : Effect.void,
      );
      assert.deepEqual(yield* Deferred.await(interrupted), {
        threadId: RESUME_CHILD_THREAD,
        turnId: RESUME_CHILD_TURN_2,
      });
      assert.lengthOf(harness.subagentUpdates(), 0);
    }).pipe(Effect.scoped, Effect.provide(layerMessagedChildTest)),
  );

  it.effect.each([
    ["shutdown", "cancelled"],
    ["activity-completed", "completed"],
    ["late-activity-completed", "completed"],
    ["stale-running", "completed"],
    ["duplicate-completed", "completed"],
  ] as const)(
    "normalizes subagent %s without losing its lifecycle",
    ([nativeStatus, expectedStatus]) =>
      Effect.gen(function* () {
        const marker = yield* Deferred.make<void>();
        const firstCompletion = yield* Deferred.make<void>();
        const stateEntry = (
          status: string,
          id: string,
        ): Extract<CodexReplay.CodexAppServerReplayEntry, { type: "emit_inbound" }> => ({
          type: "emit_inbound",
          label: id,
          frame: {
            method: "item/completed",
            params: {
              threadId: RESUME_NATIVE_THREAD,
              turnId: RESUME_NATIVE_TURN,
              item: {
                type: "collabAgentToolCall",
                id,
                tool: "listAgents",
                status: "completed",
                senderThreadId: RESUME_NATIVE_THREAD,
                receiverThreadIds: [RESUME_CHILD_THREAD],
                agentsStates: { [RESUME_CHILD_THREAD]: { status, message: null } },
              },
            },
          },
        });
        const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...codexReplayPreamble({
            nativeThreadId: RESUME_NATIVE_THREAD,
            nativeTurnId: RESUME_NATIVE_TURN,
            prompt: RESUME_PROMPT,
          }),
          resumeSubagentTranscript.entries.find(
            (e) =>
              e.type === "emit_inbound" && e.label === "item/completed/subAgentActivity-started",
          )!,
        ];
        if (nativeStatus === "late-activity-completed") {
          entries.push(
            resumeSubagentTranscript.entries.find(
              (e) => e.type === "emit_inbound" && e.label === "turn/completed/root",
            )!,
          );
        }
        if (nativeStatus === "activity-completed" || nativeStatus === "late-activity-completed") {
          entries.push({
            type: "emit_inbound",
            label: "activity-done",
            frame: {
              method: "item/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turnId: RESUME_NATIVE_TURN,
                item: {
                  type: "subAgentActivity",
                  id: "activity-done",
                  kind: "completed",
                  agentThreadId: RESUME_CHILD_THREAD,
                  agentPath: "/root/resume_agent",
                },
              },
            },
          });
        } else if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
          entries.push(stateEntry("completed", "child-completed"), {
            ...stateEntry(
              nativeStatus === "stale-running" ? "running" : "completed",
              "trailing-snapshot",
            ),
            afterMs: 100,
          });
        } else {
          entries.push(stateEntry(nativeStatus, "status-update"));
        }
        if (nativeStatus === "late-activity-completed") {
          entries.push({
            type: "emit_inbound",
            label: "late-marker",
            frame: {
              method: "turn/started",
              params: {
                threadId: RESUME_CHILD_THREAD,
                turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "inProgress" }),
              },
            },
          });
        } else {
          entries.push({
            type: "emit_inbound",
            label: "marker",
            frame: {
              method: "item/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turnId: RESUME_NATIVE_TURN,
                item: {
                  type: "agentMessage",
                  id: "marker",
                  text: "LIFECYCLE_MARKER",
                  phase: "final_answer",
                  memoryCitation: null,
                },
              },
            },
          });
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: `subagent-${nativeStatus}`, entries }),
          (event) =>
            (event.type === "message.updated" && event.message.text === "LIFECYCLE_MARKER") ||
            (nativeStatus === "late-activity-completed" &&
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === RESUME_CHILD_TURN_1)
              ? Deferred.succeed(marker, undefined)
              : event.type === "subagent.updated" && event.subagent.status === "completed"
                ? Deferred.succeed(firstCompletion, undefined)
                : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`subagent-${nativeStatus}`),
            text: RESUME_PROMPT,
          }),
        );
        if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
          yield* Deferred.await(firstCompletion);
          yield* TestClock.adjust("100 millis");
        }
        yield* Deferred.await(marker);
        const latest = harness.subagentUpdates().at(-1)!.subagent;
        assert.equal(latest.status, expectedStatus);
        if (nativeStatus === "duplicate-completed") {
          const first = harness.subagentUpdates().find((e) => e.subagent.status === "completed")!;
          assert.equal(
            DateTime.toEpochMillis(latest.completedAt!),
            DateTime.toEpochMillis(first.subagent.completedAt!),
          );
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  const errorCauseChainText = (error: unknown): string =>
    error instanceof Error ? `${error.message} ${errorCauseChainText(error.cause)}` : String(error);

  const codexReplaySourceTurn = (input: {
    readonly id: string;
    readonly ordinal: number;
    readonly nativeId: string | null;
    readonly providerThreadId: ProviderThreadId;
    readonly now: DateTime.Utc;
  }): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(input.id),
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make(`node-${input.id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${input.id}`),
    nativeTurnRef:
      input.nativeId === null
        ? { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : {
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeId: input.nativeId,
            strength: "strong",
          },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: input.now,
    completedAt: input.now,
  });

  it.effect("fails honestly when rolling back a legacy Codex thread", () =>
    Effect.gen(function* () {
      const nativeThreadId = "legacy-rollback-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "legacy-rollback-turn",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-legacy-rollback",
        entries: [
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/read",
            frame: {
              id: 3,
              method: "thread/read",
              params: { threadId: nativeThreadId, includeTurns: false },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/read",
            frame: {
              id: 3,
              result: { thread: { id: nativeThreadId, historyMode: "legacy" } },
            },
          },
        ],
      });
      const outbound: Array<string> = [];
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            outbound.push(method);
          }),
      );
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const secondTurn = codexReplaySourceTurn({
        id: "provider-turn-second",
        ordinal: 2,
        nativeId: "native-turn-second",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const error = yield* Effect.flip(
        harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-legacy-rollback"),
            appRunOrdinal: 1,
            providerTurn: firstTurn,
          },
          providerThreadTurns: [firstTurn, secondTurn],
        }),
      );

      assert.instanceOf(error, ProviderAdapter.ProviderAdapterRollbackThreadError);
      assert.include(
        errorCauseChainText(error),
        "legacy",
        "legacy rollback must surface an honest unsupported-history failure",
      );
      assert.notInclude(
        outbound,
        "thread/rollback",
        "thread/rollback must not be sent to a legacy Codex thread",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect("unarchives an unloaded Codex thread before rolling it back", () =>
    Effect.gen(function* () {
      const nativeThreadId = "archived-rollback-thread";
      const resumeParams = {
        threadId: nativeThreadId,
        excludeTurns: true,
        cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
        model: CODEX_TEST_MODEL_SELECTION.model,
        config: CodexAdapterV2.CODEX_THREAD_CONFIG,
      };
      const thread = codexReplayThreadResult({ nativeThreadId, forkedFromId: null });
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        reply: { readonly result: unknown } | { readonly error: unknown },
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, ...reply } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-archived-rollback",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "archived-rollback-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(
            3,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            {
              result: {
                thread: {
                  id: nativeThreadId,
                  historyMode: "paginated",
                  status: { type: "notLoaded" },
                },
              },
            },
          ),
          ...exchange(4, "thread/resume", resumeParams, {
            error: { code: -32600, message: `session ${nativeThreadId} is archived` },
          }),
          ...exchange(5, "thread/unarchive", { threadId: nativeThreadId }, { result: thread }),
          ...exchange(6, "thread/resume", resumeParams, { result: thread }),
          ...exchange(
            7,
            "thread/turns/list",
            {
              threadId: nativeThreadId,
              cursor: null,
              limit: 2,
              sortDirection: "desc",
              itemsView: "summary",
            },
            {
              result: {
                data: [
                  { id: "native-turn-second", items: [], status: "completed", error: null },
                  { id: "native-turn-first", items: [], status: "completed", error: null },
                ],
                nextCursor: null,
              },
            },
          ),
          ...exchange(
            8,
            "thread/revert",
            { threadId: nativeThreadId, beforeTurnId: "native-turn-second" },
            { result: thread },
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const secondTurn = codexReplaySourceTurn({
        id: "provider-turn-second",
        ordinal: 2,
        nativeId: "native-turn-second",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const snapshot = yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-archived-rollback"),
          appRunOrdinal: 1,
          providerTurn: firstTurn,
        },
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        providerThreadTurns: [firstTurn, secondTurn],
      });

      assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, nativeThreadId);
      assert.deepEqual(snapshot.providerThread.nativeConversationHeadRef, firstTurn.nativeTurnRef);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    {
      name: "to thread start keeps imported history",
      nativeTurns: ["imported-turn", "first-t3-turn"],
      target: "thread_start" as const,
      turns: [{ id: "first-t3", ordinal: 1, nativeId: "first-t3-turn" }],
      expected: ["imported-turn"],
    },
    {
      name: "to a control turn reverts the later recorded turns",
      nativeTurns: ["kept", "later", "latest"],
      target: "goal-control",
      turns: [
        { id: "latest", ordinal: 4, nativeId: "latest" },
        { id: "kept", ordinal: 1, nativeId: "kept" },
        { id: "goal-control", ordinal: 2, nativeId: null },
        { id: "later", ordinal: 3, nativeId: "later" },
      ],
      expected: ["kept"],
    },
    {
      name: "to a control turn fails when no later turn has a native ID",
      nativeTurns: ["kept", "later", "latest"],
      target: "goal-control",
      turns: [
        { id: "latest", ordinal: 4, nativeId: null },
        { id: "kept", ordinal: 1, nativeId: "kept" },
        { id: "goal-control", ordinal: 2, nativeId: null },
        { id: "later", ordinal: 3, nativeId: null },
      ],
      expected: null,
    },
  ])(
    "rewinding Codex twice $name",
    ({ nativeTurns: initialNativeTurns, target, turns, expected }) =>
      Effect.gen(function* () {
        const scenario = "codex-rewind-retry";
        const nativeThreadId = "rewind-retry-thread";
        const nativeTurns = [...initialNativeTurns];
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: initialNativeTurns.at(-1) ?? "unused",
          prompt: "unused",
        });
        const thread = codexReplayThreadResult({ nativeThreadId, forkedFromId: null });
        const client = yield* CodexClient.make(
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.fromQueue(input),
            stderr: () => Sink.drain,
            stdout: () =>
              Sink.forEach((chunk: string | Uint8Array) =>
                Effect.gen(function* () {
                  const { id, method, params } = JSON.parse(
                    typeof chunk === "string" ? chunk : decoder.decode(chunk),
                  ) as { id?: number; method: string; params?: { beforeTurnId?: string } };
                  if (id === undefined) return;
                  const emit = (result: unknown) =>
                    Queue.offer(input, encoder.encode(JSON.stringify({ id, result }) + "\n"));
                  if (method === "thread/turns/list") {
                    yield* emit({
                      data: nativeTurns
                        .toReversed()
                        .map((id) => ({ id, items: [], status: "completed", error: null })),
                      nextCursor: null,
                    });
                    return;
                  }
                  if (method === "thread/revert") {
                    const boundary = nativeTurns.indexOf(params?.beforeTurnId ?? "");
                    assert.isAtLeast(boundary, 0);
                    nativeTurns.splice(boundary);
                  }
                  if (method === "thread/read" || method === "thread/revert") {
                    yield* emit({
                      thread: { ...thread.thread, projectId: null, historyMode: "paginated" },
                    });
                    return;
                  }
                  const response = preamble.find(
                    (entry) => entry.type === "emit_inbound" && entry.label === method,
                  );
                  if (response?.type === "emit_inbound" && Predicate.isObject(response.frame)) {
                    yield* emit(response.frame.result);
                  } else {
                    yield* Queue.offer(
                      input,
                      encoder.encode(
                        JSON.stringify({ id, error: { code: -32601, message: method } }) + "\n",
                      ),
                    );
                  }
                }),
              ),
          }),
        );
        const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
          instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          clientFactory: { open: () => Effect.succeed(client) },
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
            Effect.orDie,
          ),
        });
        const threadId = ThreadId.make(scenario);
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(scenario),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const now = yield* DateTime.now;
        const providerThreadTurns = turns.map((turn) =>
          codexReplaySourceTurn({ ...turn, providerThreadId: providerThread.id, now }),
        );
        const targetTurn = providerThreadTurns.find((turn) => turn.id === target);
        const rollback = runtime
          .rollbackThread({
            providerThread,
            target:
              targetTurn === undefined
                ? {
                    type: "thread_start",
                    checkpointId: CheckpointId.make(scenario),
                    appRunOrdinal: 0,
                  }
                : {
                    type: "provider_turn",
                    checkpointId: CheckpointId.make(scenario),
                    appRunOrdinal: targetTurn.ordinal,
                    // The durable record owns the boundary when the target carries a stale ordinal.
                    providerTurn: { ...targetTurn, ordinal: 4 },
                  },
            providerThreadTurns,
          })
          .pipe(Effect.exit);
        assert.equal(Exit.isSuccess(yield* rollback), expected !== null);
        assert.deepEqual(nativeTurns, expected ?? initialNativeTurns);
        // A failed file restore retries with the original T3 turn records.
        assert.equal(Exit.isSuccess(yield* rollback), expected !== null);
        assert.deepEqual(nativeTurns, expected ?? initialNativeTurns);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("does not revert the kept Codex turn when a rollback is retried", () =>
    Effect.gen(function* () {
      const nativeThreadId = "retried-rollback-thread";
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        result: unknown,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, result } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-retried-rollback",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "retried-rollback-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(
            3,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            { thread: { id: nativeThreadId, historyMode: "paginated" } },
          ),
          ...exchange(
            4,
            "thread/turns/list",
            {
              threadId: nativeThreadId,
              cursor: null,
              limit: 100,
              sortDirection: "desc",
              itemsView: "summary",
            },
            {
              data: [{ id: "native-turn-1", items: [], status: "completed", error: null }],
              nextCursor: null,
            },
          ),
          ...exchange(
            5,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            codexReplayThreadResult({ nativeThreadId, forkedFromId: null }),
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const providerTurn = (ordinal: number) =>
        codexReplaySourceTurn({
          id: `provider-turn-${ordinal}`,
          ordinal,
          nativeId: `native-turn-${ordinal}`,
          providerThreadId: harness.providerThread.id,
          now,
        });
      const keptTurn = providerTurn(1);
      // A failed file restore retries after the first attempt already reverted every newer turn.
      // 100 newer turns hit the page-size cap, so a count-based revert sends this same request.
      const snapshot = yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-retried-rollback"),
          appRunOrdinal: 1,
          providerTurn: keptTurn,
        },
        providerThreadTurns: [
          keptTurn,
          ...Array.from({ length: 100 }, (_, index) => providerTurn(index + 2)),
        ],
      });

      assert.deepEqual(snapshot.providerThread.nativeConversationHeadRef, keptTurn.nativeTurnRef);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect(
    "falls back to fork-local thread/revert on paginated history when the source turn lacks a native reference",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "fallback-source-thread";
        const forkThreadId = "fallback-fork-thread";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "fallback-source-turn",
          prompt: "unused",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-fork-paginated-fallback",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: nativeThreadId,
                }),
              },
            },
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: 4,
                method: "thread/read",
                params: { threadId: forkThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame: {
                id: 4,
                result: { thread: { id: forkThreadId, historyMode: "paginated" } },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                method: "thread/turns/list",
                params: {
                  threadId: forkThreadId,
                  cursor: null,
                  limit: 1,
                  sortDirection: "desc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                result: {
                  data: [{ id: "native-turn-second", items: [], status: "completed", error: null }],
                  nextCursor: null,
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/revert",
              frame: {
                id: 6,
                method: "thread/revert",
                params: { threadId: forkThreadId, beforeTurnId: "native-turn-second" },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/revert",
              frame: {
                id: 6,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: null,
                }),
              },
            },
          ],
        });
        const outbound: Array<string> = [];
        const forkThreadEnvs: Array<unknown> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              outbound.push(method);
              if (method === "thread/fork") forkThreadEnvs.push(threadEnvOf(params));
            }),
        );
        const now = yield* DateTime.now;
        const firstTurn = codexReplaySourceTurn({
          id: "provider-turn-first",
          ordinal: 1,
          nativeId: null,
          providerThreadId: harness.providerThread.id,
          now,
        });
        const secondTurn = codexReplaySourceTurn({
          id: "provider-turn-second",
          ordinal: 2,
          nativeId: "native-turn-second",
          providerThreadId: harness.providerThread.id,
          now,
        });

        const forkedProviderThread = yield* harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          sourceProviderTurns: [firstTurn, secondTurn],
          providerTurnId: firstTurn.id,
          targetThreadId: ThreadId.make("thread-fork-paginated-fallback-target"),
        });

        assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, forkThreadId);
        assert.notEqual(forkedProviderThread.id, harness.providerThread.id);
        assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, firstTurn.id);
        assert.deepEqual(outbound.slice(-2), ["thread/turns/list", "thread/revert"]);
        assert.deepEqual(forkThreadEnvs, ["thread-fork-paginated-fallback-target"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("unarchives an archived Codex source thread before forking it", () =>
    Effect.gen(function* () {
      const nativeThreadId = "archived-fork-source";
      const forkThreadId = "archived-fork-target";
      const forkParams = {
        threadId: nativeThreadId,
        lastTurnId: "native-turn-first",
        excludeTurns: true,
        config: CodexAdapterV2.CODEX_THREAD_CONFIG,
      };
      const exchange = (
        id: number,
        method: string,
        params: unknown,
        reply: { readonly result: unknown } | { readonly error: unknown },
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, ...reply } },
      ];
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-archived-fork",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "archived-fork-turn",
            prompt: "unused",
          }).slice(0, 5),
          ...exchange(3, "thread/fork", forkParams, {
            error: {
              code: -32600,
              message: `session ${nativeThreadId} is archived. Run \`codex unarchive ${nativeThreadId}\` to unarchive it first.`,
            },
          }),
          ...exchange(
            4,
            "thread/unarchive",
            { threadId: nativeThreadId },
            { result: codexReplayThreadResult({ nativeThreadId, forkedFromId: null }) },
          ),
          ...exchange(5, "thread/fork", forkParams, {
            result: codexReplayThreadResult({
              nativeThreadId: forkThreadId,
              forkedFromId: nativeThreadId,
            }),
          }),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const forkedProviderThread = yield* harness.runtime.forkThread({
        sourceProviderThread: harness.providerThread,
        sourceProviderTurns: [firstTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-archived-fork-target"),
      });

      assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, forkThreadId);
      assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, firstTurn.id);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    "Codex completes it later",
    "its thread is unloaded",
    "Codex completes it after the session's Stop deadline",
    "Codex completes it after a second Stop fails",
  ] as const)("keeps a turn open after an unconfirmed Stop until %s", (ending) =>
    Effect.gen(function* () {
      const nativeThreadId = "unconfirmed-stop-thread";
      const nativeTurnId = "unconfirmed-stop-turn";
      const usage = {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      };
      const pastDeadline = ending === "Codex completes it after the session's Stop deadline";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `unconfirmed-stop-${ending.length}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            {
              type: "expect_outbound",
              label: "turn/interrupt",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: nativeThreadId, turnId: nativeTurnId },
              },
            },
            {
              type: "emit_inbound",
              label: "still working",
              frame: {
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/interrupt",
              // A slow acknowledgement leaves the adapter's own wait running past the deadline.
              ...(pastDeadline ? { afterMs: 6_000 } : {}),
              frame: { id: 4, result: {} },
            },
            ...(ending === "its thread is unloaded"
              ? ([
                  {
                    type: "expect_outbound",
                    label: "thread/unsubscribe",
                    frame: {
                      id: 5,
                      method: "thread/unsubscribe",
                      params: { threadId: nativeThreadId },
                    },
                  },
                  {
                    type: "emit_inbound",
                    label: "thread/unsubscribe",
                    frame: { id: 5, result: { status: "unsubscribed" } },
                  },
                ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)
              : ([
                  ...(ending === "Codex completes it after a second Stop fails"
                    ? ([
                        {
                          type: "expect_outbound",
                          label: "turn/interrupt/second",
                          frame: {
                            id: 5,
                            method: "turn/interrupt",
                            params: { threadId: nativeThreadId, turnId: nativeTurnId },
                          },
                        },
                        {
                          type: "emit_inbound",
                          label: "turn/interrupt/second",
                          frame: { id: 5, error: { code: -32603, message: "internal error" } },
                        },
                      ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)
                    : []),
                  {
                    type: "emit_inbound",
                    label: "turn/completed",
                    afterMs: 20_000,
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                      },
                    },
                  },
                ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>)),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-unconfirmed-stop"),
          text: "work",
        }),
      );
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId,
          }),
        })
        .pipe(
          // The session manager bounds every Stop the same way.
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.fail({ _tag: "SessionStopDeadline" } as const),
          }),
          Effect.result,
          Effect.forkScoped,
        );
      // Codex received the interrupt and kept reporting work on the turn.
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.tokenUsage?.usedTokens === usage.totalTokens,
        ),
      );
      yield* TestClock.adjust(pastDeadline ? "15 seconds" : "10 seconds");

      const stopped = yield* Fiber.join(stopping);
      assert.equal(
        stopped._tag === "Failure" ? stopped.failure._tag : "confirmed",
        pastDeadline ? "SessionStopDeadline" : "ProviderAdapterInterruptTimeoutError",
      );
      assert.deepEqual(harness.terminalEvents(), []);

      if (ending === "Codex completes it after a second Stop fails") {
        const second = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CodexAdapterV2.CODEX_DRIVER_KIND,
              nativeTurnId,
            }),
          })
          .pipe(Effect.result);
        assert.equal(second._tag, "Failure");
        assert.deepEqual(harness.terminalEvents(), []);
      }
      if (ending === "its thread is unloaded") {
        yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      } else {
        yield* TestClock.adjust("20 seconds");
      }
      yield* harness.awaitTerminal(1);
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["interrupted"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerAdapterServices,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );

  describe("native goals", () => {
    const nativeThreadId = "goal-thread";
    const objective = "Ship the feature";
    const codexGoal = (status: string, tokensUsed: number) => ({
      threadId: nativeThreadId,
      objective,
      status,
      tokenBudget: null,
      tokensUsed,
      timeUsedSeconds: 3,
      createdAt: 1782622440,
      updatedAt: 1782622450,
    });
    const notification = (
      label: string,
      method: string,
      params: unknown,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label,
      frame: { method, params },
    });
    const request = (id: number, method: string, params: unknown, result: unknown) =>
      [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, result } },
      ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
    const withReplayRequestId = (
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
      id: number,
    ) =>
      entries.map((entry) =>
        "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
          ? { ...entry, frame: { ...entry.frame, id } }
          : entry,
      );
    const sessionStart = codexReplayPreamble({
      nativeThreadId,
      nativeTurnId: "unused",
      prompt: "unused",
    }).slice(0, 5);
    const goalTurnInput = (
      harness: {
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      },
      text: string,
    ) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("goal-attempt"),
            text,
          }),
        ),
      );
    const providerGoals = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread.goal?.status ?? null] : [],
      );

    it.effect("keeps a /goal run open across the turns Codex continues on its own", () =>
      Effect.gen(function* () {
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective, status: "paused" },
              { goal: codexGoal("paused", 0) },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "goal-turn-1",
                prompt: objective,
                sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${objective}`,
              }).slice(5),
              5,
            ),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 0) },
            ),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-1",
              goal: codexGoal("active", 0),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-1", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-2",
              goal: codexGoal("complete", 1200),
            }),
            notification("continuation done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${objective}`));
        yield* harness.firstTerminal;

        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId,
          });
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [[providerTurnId("goal-turn-2"), "completed"]],
        );
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [
                  [
                    event.providerTurn.id,
                    event.providerTurn.runAttemptId,
                    event.providerTurn.ordinal,
                  ],
                ]
              : [],
          ),
          [
            [providerTurnId("goal-turn-1"), RunAttemptId.make("goal-attempt"), 1],
            [providerTurnId("goal-turn-2"), RunAttemptId.make("goal-attempt"), 2],
          ],
        );
        // The goal is set paused until its first turn starts; only the result shows.
        assert.notInclude(providerGoals(harness.events), "paused");
        assert.equal(providerGoals(harness.events).at(-1), "complete");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("rejects an oversized /goal objective before any goal request", () =>
      Effect.gen(function* () {
        const oversized = "x".repeat(4001);
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "goal-oversized", entries: sessionStart }),
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        const start = yield* harness.runtime
          .startTurn(yield* goalTurnInput(harness, `/goal ${oversized}`))
          .pipe(Effect.result);

        assert.deepEqual(
          requests.filter((method) => method.startsWith("thread/goal/") || method === "turn/start"),
          [],
        );
        assert.equal(start._tag, "Failure");
        if (start._tag === "Failure") {
          const { message } = makeProviderFailure({ cause: start.failure });
          assert.match(message, /4,?001/u);
          assert.match(message, /4,?000/u);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("shows the goal on /goal edit with extra text instead of replacing it", () =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "goal-edit-with-text",
            entries: [
              ...sessionStart,
              ...request(
                3,
                "thread/goal/get",
                { threadId: nativeThreadId },
                { goal: codexGoal("active", 42) },
              ),
            ],
          }),
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          yield* goalTurnInput(harness, "/goal edit Add a regression test"),
        );
        yield* harness.firstTerminal;

        assert.deepEqual(
          requests.filter((method) => method.startsWith("thread/goal/") || method === "turn/start"),
          ["thread/goal/get"],
        );
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("sends a /goal objective at the 4000 character limit unchanged", () =>
      Effect.gen(function* () {
        const atLimit = "y".repeat(4000);
        const goal = (status: string) => ({ ...codexGoal(status, 0), objective: atLimit });
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-at-limit",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective: atLimit, status: "paused" },
              { goal: goal("paused") },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "goal-turn-limit",
                prompt: atLimit,
                sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${atLimit}`,
              }).slice(5),
              5,
            ),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: goal("active") },
            ),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-limit",
              goal: goal("complete"),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-limit", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${atLimit}`));
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("settles a run held for the next goal turn when Stop arrives in between", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-between-turns",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("paused", 10),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-hold-attempt"),
            text: prompt,
          }),
        );
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId: "goal-turn",
        });
        const turnStatuses = () =>
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.id === providerTurnId
              ? [event.providerTurn.status]
              : [],
          );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        assert.deepEqual(turnStatuses(), ["running"]);
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });
        yield* harness.firstTerminal;

        assert.notInclude(requests, "turn/interrupt");
        assert.deepEqual(turnStatuses(), ["running", "completed"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("reactivates a blocked goal on /goal resume", () =>
      Effect.gen(function* () {
        const requests: Array<[string, unknown]> = [];
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-resume-blocked",
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("blocked", 10) },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "resume-turn", prompt: "" })
                .slice(5)
                .map((entry) =>
                  entry.type === "expect_outbound" &&
                  entry.label === "turn/start" &&
                  Predicate.isObject(entry.frame) &&
                  "params" in entry.frame &&
                  Predicate.isObject(entry.frame.params)
                    ? {
                        ...entry,
                        frame: { ...entry.frame, params: { ...entry.frame.params, input: [] } },
                      }
                    : entry,
                ),
              4,
            ),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 10) },
            ),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript, undefined, (method, params) =>
          Effect.sync(() => {
            requests.push([method, params]);
          }),
        );
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "/goal resume"));

        assert.deepInclude(requests, [
          "thread/goal/set",
          { threadId: nativeThreadId, status: "active" },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("does not reactivate a goal Codex blocks while its first turn starts", () =>
      Effect.gen(function* () {
        const requests: Array<[string, unknown]> = [];
        const [turnStart, ...turnStartRest] = withReplayRequestId(
          codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "goal-turn-1",
            prompt: objective,
            sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${objective}`,
          }).slice(5),
          5,
        );
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-blocked-during-start",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective, status: "paused" },
              { goal: codexGoal("paused", 0) },
            ),
            turnStart!,
            notification("goal blocked", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-1",
              goal: codexGoal("blocked", 0),
            }),
            ...turnStartRest,
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript, undefined, (method, params) =>
          Effect.sync(() => {
            requests.push([method, params]);
          }),
        );
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${objective}`));

        assert.notDeepInclude(requests, [
          "thread/goal/set",
          { threadId: nativeThreadId, status: "active" },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("moves a Stop that names an earlier goal turn to the turn Codex continued with", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-after-continuation",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-a", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              goal: codexGoal("active", 10),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-a", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "inProgress" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-b",
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              5,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-b" },
              {},
            ),
            notification("continuation interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-successor-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn-a",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses a goal Codex does not continue before its run settles", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation-expired",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-expired-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        assert.lengthOf(harness.terminalEvents(), 0);
        yield* TestClock.adjust("5 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(providerGoals(harness.events), ["active", "active", "paused"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses a goal at once while a delegated task will wake the thread", () =>
      Effect.gen(function* () {
        const lookupStarted = yield* Deferred.make<void>();
        const lookupAnswered = yield* Deferred.make<void>();
        const turnStart = (id: number, text: string) =>
          Effect.map(
            CodexAdapterV2.buildCodexTurnStartParams({
              nativeThreadId,
              codexInput: [{ type: "text", text }],
              runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              hasT3Mcp: true,
            }),
            (params): CodexReplay.CodexAppServerReplayEntry => ({
              type: "expect_outbound",
              label: "turn/start",
              frame: { id, method: "turn/start", params },
            }),
          );
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-paused-for-wake",
          entries: [
            ...sessionStart,
            yield* turnStart(3, "Delegate and wait"),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt: "" }).slice(
                6,
              ),
              3,
            ),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            // Codex continues before the wake lookup answers.
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(
              6,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-2" },
              {},
            ),
            // The next turn starts only after Codex reports that the stopped turn ended.
            notification("continuation stopped", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "interrupted" }),
            }),
            ...request(
              7,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("paused", 10) },
            ),
            yield* turnStart(8, "Child finished"),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "wake-turn", prompt: "" }).slice(
                6,
              ),
              8,
            ),
            ...request(
              9,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 10) },
            ),
            notification("goal resumed", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "wake-turn",
              goal: codexGoal("active", 10),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test"),
          threadId: harness.threadId,
          providerSessionId: "wake-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: true,
          hasPendingWake: Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(lookupAnswered)),
            Effect.as(true),
          ),
        });
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "Delegate and wait"));
        yield* Deferred.await(lookupStarted);
        yield* Deferred.succeed(lookupAnswered, undefined);
        // Settles without waiting out the continuation grace.
        yield* harness.firstTerminal;
        assert.deepEqual(providerGoals(harness.events), ["active", "paused"]);
        assert.isTrue(
          harness.events.findLast((event) => event.type === "provider_thread.updated")
            ?.providerThread.goal?.resumeOnWake,
        );
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
        yield* harness.until(() => harness.terminalEvents().length === 1);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [event.providerTurn.ordinal]
              : [],
          ),
          [1],
        );

        // Inspecting the goal must not cancel its resume on the wake.
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "/goal"));
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "Child finished"));
        yield* harness.until(() => providerGoals(harness.events).at(-1) === "active");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect.each([
      { name: "worker wake", resumeOnWake: true, currentStatus: "paused", activates: true },
      { name: "operator pause", resumeOnWake: false, currentStatus: "paused", activates: false },
      { name: "provider blocked", resumeOnWake: true, currentStatus: "blocked", activates: false },
    ])("handles a persisted goal after adapter restart: $name", (scenario) =>
      Effect.gen(function* () {
        const text = "Child finished";
        const wakeTurn = "worker-wake-turn";
        const requestId = scenario.resumeOnWake ? 4 : 3;
        const transcript = makeCodexReplayTranscript({
          scenario: `durable-goal-${scenario.name.replaceAll(" ", "-")}`,
          entries: [
            ...sessionStart,
            ...(scenario.resumeOnWake
              ? request(
                  3,
                  "thread/goal/get",
                  { threadId: nativeThreadId },
                  { goal: codexGoal(scenario.currentStatus, 10) },
                )
              : []),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: wakeTurn, prompt: text }).slice(
                5,
              ),
              requestId,
            ),
            ...(scenario.activates
              ? [
                  ...request(
                    requestId + 1,
                    "thread/goal/set",
                    { threadId: nativeThreadId, status: "active" },
                    { goal: codexGoal("active", 10) },
                  ),
                  notification("goal complete", "thread/goal/updated", {
                    threadId: nativeThreadId,
                    turnId: wakeTurn,
                    goal: codexGoal("complete", 11),
                  }),
                ]
              : []),
            notification("wake done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: wakeTurn, status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const providerThread = {
          ...harness.providerThread,
          goal: {
            objective,
            status: "paused" as const,
            tokensUsed: 10,
            tokenBudget: null,
            timeUsedSeconds: 3,
            ...(scenario.resumeOnWake ? { resumeOnWake: true as const } : {}),
          },
        };
        yield* harness.runtime.startTurn(
          yield* goalTurnInput({ ...harness, providerThread }, text),
        );
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
        if (scenario.activates) {
          assert.equal(providerGoals(harness.events).at(-1), "complete");
        } else {
          assert.notInclude(providerGoals(harness.events), "active");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("keeps a goal waiting for the wake when the wake turn fails to start", () =>
      Effect.gen(function* () {
        const text = "Child finished";
        const wakeTurn = "worker-wake-turn";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: wakeTurn,
          prompt: text,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "durable-goal-failed-wake-start",
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("paused", 10) },
            ),
            ...withReplayRequestId(preamble.slice(5, 6), 4),
            {
              type: "emit_inbound",
              label: "turn/start",
              frame: { id: 4, error: { code: -32600, message: "turn start failed" } },
            },
            ...withReplayRequestId(preamble.slice(5), 5),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 10) },
            ),
            notification("goal resumed", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: wakeTurn,
              goal: codexGoal("active", 10),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const input = yield* goalTurnInput(
          {
            ...harness,
            providerThread: {
              ...harness.providerThread,
              goal: { objective, status: "paused", resumeOnWake: true },
            },
          },
          text,
        );
        yield* Effect.flip(harness.runtime.startTurn(input));
        yield* harness.runtime.startTurn(input);
        yield* harness.until(() => providerGoals(harness.events).at(-1) === "active");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect.each(["paused", "clear", "active", "blocked"])("failed wake after %s", (kind) =>
      Effect.gen(function* () {
        const text = "Child finished";
        const wakeTurn = "worker-wake-turn";
        const threadId = nativeThreadId;
        const activeGoal = codexGoal("active", 11);
        const goalUpdate = (goal: ReturnType<typeof codexGoal>) =>
          notification("goal updated", "thread/goal/updated", { threadId, turnId: null, goal });
        const next = { nativeThreadId, nativeTurnId: "next-turn", prompt: text };
        const transcript = makeCodexReplayTranscript({
          scenario: "durable-goal-failed-wake-activation",
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("paused", 10) },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: wakeTurn, prompt: text }).slice(
                5,
              ),
              4,
            ),
            {
              type: "expect_outbound",
              label: "resume goal",
              frame: {
                id: 5,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "active" },
              },
            },
            ...(kind === "clear" ? [notification(kind, "thread/goal/cleared", { threadId })] : []),
            ...(kind === "active" || kind === "blocked" ? [goalUpdate(codexGoal(kind, 11))] : []),
            goalUpdate(codexGoal("paused", 11)),
            notification("wake done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: wakeTurn, status: "completed" }),
            }),
            {
              type: "emit_inbound",
              label: "resume goal failed",
              frame: { id: 5, error: { code: -32603, message: "goal update failed" } },
            },
            ...withReplayRequestId(codexReplayPreamble(next).slice(5), 6),
            ...request(7, "thread/goal/set", { threadId, status: "active" }, { goal: activeGoal }),
            goalUpdate(activeGoal),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const waitingGoal = {
          objective,
          status: "paused" as const,
          tokensUsed: 10,
          tokenBudget: null,
          timeUsedSeconds: 3,
          resumeOnWake: true as const,
        };
        const input = yield* goalTurnInput(
          { ...harness, providerThread: { ...harness.providerThread, goal: waitingGoal } },
          text,
        );
        const failure = yield* Effect.flip(harness.runtime.startTurn(input));
        assert.include(String(failure.cause), "goal update failed");
        yield* harness.firstTerminal;

        const update = harness.events.findLast((event) => event.type === "provider_thread.updated");
        const latestGoal = update?.providerThread.goal;
        assert.equal(latestGoal?.status, "paused");
        if (kind === "clear" || kind === "active")
          return assert.isUndefined(latestGoal?.resumeOnWake);
        assert.equal(latestGoal?.resumeOnWake, true);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, text));
        yield* harness.until(() => providerGoals(harness.events).at(-1) === "active");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("stops a turn Codex starts while the expiry pause is in flight", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation-during-expiry",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            {
              type: "expect_outbound",
              label: "pause",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("paused", 11),
            }),
            notification("late continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              6,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-2" },
              {},
            ),
            {
              type: "emit_inbound",
              label: "paused",
              frame: { id: 4, result: { goal: codexGoal("paused", 11) } },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-race-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* TestClock.adjust("5 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [
            [
              (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
                driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                nativeTurnId: "goal-turn",
              }),
              "completed",
            ],
          ],
        );
        assert.equal(providerGoals(harness.events).at(-1), "paused");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("settles the run when Codex never answers the expiry pause", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-expiry-pause-unanswered",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            {
              type: "expect_outbound",
              label: "pause",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-unanswered-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.tokensUsed === 11,
          ),
        );
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("10 seconds");
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("Stop prevents a capacity retry while pausing its goal", () =>
      Effect.gen(function* () {
        const nativeTurnId = "goal-capacity-stop";
        const prompt = "Keep going";
        const retrying = yield* Deferred.make<void>();
        const pausing = yield* Deferred.make<void>();
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "goal-capacity-stop",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              notification("goal active", "thread/goal/updated", {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                goal: codexGoal("active", 10),
              }),
              notification("capacity failure", "turn/completed", {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  error: {
                    message: "Selected model is at capacity.",
                    codexErrorInfo: "serverOverloaded",
                  },
                },
              }),
              {
                type: "expect_outbound",
                frame: {
                  id: 4,
                  method: "thread/goal/set",
                  params: { threadId: nativeThreadId, status: "paused" },
                },
              },
              {
                type: "emit_inbound",
                afterMs: 3_000,
                frame: { id: 4, result: { goal: codexGoal("paused", 10) } },
              },
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running"
              ? Deferred.succeed(retrying, undefined)
              : Effect.void,
          (method) =>
            Effect.gen(function* () {
              requests.push(method);
              if (method === "thread/goal/set") yield* Deferred.succeed(pausing, undefined);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-capacity-stop"),
            text: prompt,
          }),
        );
        yield* Deferred.await(retrying);
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CodexAdapterV2.CODEX_DRIVER_KIND,
              nativeTurnId,
            }),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pausing);
        yield* TestClock.adjust("3 seconds");
        assert.lengthOf(
          requests.filter((method) => method === "turn/start"),
          1,
        );
        yield* Fiber.join(stopping);
        yield* harness.awaitTerminal(1);
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("pauses an active goal before Stop interrupts its turn", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(5, "turn/interrupt", { threadId: nativeThreadId, turnId: "goal-turn" }, {}),
            notification("interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "interrupted" }),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-stop-attempt"),
            text: prompt,
          }),
        );
        yield* harness.until(() => providerGoals(harness.events).includes("active"));
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn",
          }),
        });
        yield* harness.firstTerminal;

        assert.deepEqual(requests.slice(-2), ["thread/goal/set", "turn/interrupt"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    // regression: #21865 goal turns Codex continues after a server restart ran with no UI
    it.effect.each(["decoded", "undecodable"] as const)(
      "pauses a goal turn Codex starts on a resumed thread whose response is %s",
      (resumeResponse) =>
        Effect.gen(function* () {
          const transcript = makeCodexReplayTranscript({
            scenario: "goal-turn-after-resume",
            entries: [
              ...sessionStart,
              ...request(
                3,
                "thread/resume",
                {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
                resumeResponse === "decoded"
                  ? { thread: { id: nativeThreadId, updatedAt: 1782622450 } }
                  : { thread: { id: nativeThreadId } },
              ),
              notification("goal resumed", "thread/goal/updated", {
                threadId: nativeThreadId,
                turnId: null,
                goal: codexGoal("active", 10),
              }),
              notification("goal continuation", "turn/started", {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: "orphan-goal-turn", status: "inProgress" }),
              }),
              ...request(
                4,
                "thread/goal/set",
                { threadId: nativeThreadId, status: "paused" },
                { goal: codexGoal("paused", 10) },
              ),
              ...request(
                5,
                "turn/interrupt",
                { threadId: nativeThreadId, turnId: "orphan-goal-turn" },
                {},
              ),
              notification("interrupted", "turn/completed", {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: "orphan-goal-turn", status: "interrupted" }),
              }),
            ],
          });
          const requests: Array<[string, unknown]> = [];
          const interrupted = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(
            transcript,
            () => Effect.void,
            (method, params) =>
              Effect.sync(() => {
                requests.push([method, params]);
              }).pipe(
                Effect.andThen(
                  method === "turn/interrupt"
                    ? Deferred.succeed(interrupted, undefined)
                    : Effect.void,
                ),
              ),
          );
          const resumed = yield* harness.runtime
            .resumeThread({
              providerThread: harness.providerThread,
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            })
            .pipe(Effect.exit);
          assert.equal(Exit.isSuccess(resumed), resumeResponse === "decoded");
          yield* Deferred.await(interrupted);
          const goalStatuses = () =>
            harness.events.flatMap((event) =>
              event.type === "provider_thread.updated"
                ? [event.providerThread.goal?.status ?? null]
                : [],
            );
          yield* harness.until(() => goalStatuses().length > 0);
          assert.deepEqual(goalStatuses(), ["active"]);
          assert.deepEqual(requests.slice(-2), [
            ["thread/goal/set", { threadId: nativeThreadId, status: "paused" }],
            ["turn/interrupt", { threadId: nativeThreadId, turnId: "orphan-goal-turn" }],
          ]);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerAdapterServices,
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        ),
    );

    // regression: after a server update every active Codex goal stayed paused and agents stopped their child tasks
    it.effect.each([
      { name: "continues an active goal Codex reported on load", goal: "active", late: false },
      { name: "continues an active goal Codex reported late", goal: "active", late: true },
      { name: "leaves a goal the user paused", goal: "paused", late: false },
      { name: "pauses the goal for another run's turn", goal: "active", late: false, other: true },
      {
        name: "pauses the goal of a run stopped first",
        goal: "active",
        late: false,
        stopped: true,
      },
      {
        name: "pauses the goal of a run stopped before Codex reported it",
        goal: "active",
        late: true,
        stopped: true,
      },
      {
        name: "continues the goal in a run that retries a failed start",
        goal: "active",
        late: false,
        retried: true,
      },
    ] as const)("after a restart, $name", ({ goal, late, other, stopped, retried }) =>
      Effect.gen(function* () {
        const active = goal === "active";
        // Codex reports the goal after it answers a load, and continues an active one in its own turn.
        const readGoal = request(
          4,
          "thread/goal/get",
          { threadId: nativeThreadId },
          { goal: codexGoal(goal, 10) },
        );
        const resume = request(
          3,
          "thread/resume",
          {
            threadId: nativeThreadId,
            excludeTurns: true,
            config: CodexAdapterV2.CODEX_THREAD_CONFIG,
            // The turn Codex starts on load must not run with the permissions of an earlier mode.
            approvalPolicy: "untrusted",
            approvalsReviewer: "user",
            sandbox: "read-only",
          },
          { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
        );
        const interrupt = request(
          late ? 5 : 4,
          "turn/interrupt",
          { threadId: nativeThreadId, turnId: "codex-goal-turn" },
          {},
        );
        const pausesGoal = other === true || stopped === true;
        const turnId = (late ? 5 : 4) + (active ? 1 : 0) + (pausesGoal ? 1 : 0);
        const restartText = "Continue where you left off.";
        const text = other ? "What is the status?" : restartText;
        const turnStart = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId,
          codexInput: [{ type: "text", text }],
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `goal-restart-${goal}-${late}-${other === true}-${stopped === true}`,
          entries: [
            ...sessionStart,
            ...resume.slice(0, 1),
            ...(active ? resume.slice(1) : []),
            ...(late ? readGoal.slice(0, 1) : []),
            notification("goal on load", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal(goal, 10),
            }),
            // Nothing follows a paused goal's report, so the load returns with it to order the test.
            ...(active ? [] : resume.slice(1)),
            ...(active
              ? [
                  notification("goal continuation", "turn/started", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "codex-goal-turn", status: "inProgress" }),
                  }),
                  ...interrupt.slice(0, 1),
                  ...(late ? readGoal.slice(1) : []),
                  ...interrupt.slice(1),
                  notification("interrupted", "turn/completed", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "codex-goal-turn", status: "interrupted" }),
                  }),
                ]
              : []),
            ...(pausesGoal
              ? request(
                  turnId - 1,
                  "thread/goal/set",
                  { threadId: nativeThreadId, status: "paused" },
                  { goal: codexGoal("paused", 10) },
                )
              : []),
            ...(stopped
              ? []
              : [
                  ...request(turnId, "turn/start", turnStart, {
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "inProgress" }),
                  }),
                  notification("turn started", "turn/started", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "inProgress" }),
                  }),
                  notification("turn done", "turn/completed", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "completed" }),
                  }),
                ]),
            ...(active && !pausesGoal
              ? [
                  notification("continuation", "turn/started", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
                  }),
                  notification("goal complete", "thread/goal/updated", {
                    threadId: nativeThreadId,
                    turnId: "goal-turn-2",
                    goal: codexGoal("complete", 1200),
                  }),
                  notification("continuation done", "turn/completed", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
                  }),
                ]
              : []),
          ],
        });
        const goalSets: Array<unknown> = [];
        const turnStopped = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              if (method === "thread/goal/set") goalSets.push(params);
            }),
          undefined,
          (entry) =>
            entry.label === "turn/interrupt"
              ? Deferred.succeed(turnStopped, undefined)
              : Effect.void,
        );
        const continuation = {
          ...(yield* goalTurnInput(harness, restartText)),
          restartContinuationOfRunId: RunId.make("run-before-restart"),
        };
        yield* harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          // The thread ran with full access before the restart, and the user lowered it since.
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: "approval-required" },
          restartContinuationRunId: continuation.runId,
        });
        if (active && !late) yield* Deferred.await(turnStopped);
        if (stopped) {
          // A Stop before the run's turn starts. Only the run the load is for can end it.
          const { providerThread } = harness;
          yield* harness.runtime.endRestartLoad!({ providerThread, runId: RunId.make("other") });
          assert.deepEqual(goalSets, []);
          yield* harness.runtime.endRestartLoad!({ providerThread, runId: continuation.runId });
          // No run reads the thread's events after a Stop, so the session must store the pause.
          yield* harness.until(() =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.sessionScoped === true &&
                event.providerThread.goal?.status === "paused",
            ),
          );
        } else {
          const { restartContinuationOfRunId: _failedRunId, ...retry } = {
            ...continuation,
            runId: RunId.make("retry-run"),
          };
          if (retried) {
            // The retry finds the thread loaded, so no second load names it. Its failed run
            // ends after that and must leave the goal alone.
            const { providerThread } = harness;
            const runId = continuation.runId;
            yield* harness.runtime.retryRestartLoad!({
              providerThread,
              runId,
              retryRunId: retry.runId,
            });
            yield* harness.runtime.endRestartLoad!({ providerThread, runId });
          }
          yield* harness.runtime.startTurn(
            retried
              ? retry
              : other
                ? makeCodexTestTurnInput({
                    threadId: harness.threadId,
                    providerThread: harness.providerThread,
                    now: yield* DateTime.now,
                    attemptId: RunAttemptId.make("other-attempt"),
                    text: "What is the status?",
                  })
                : continuation,
          );
          yield* harness.firstTerminal;
        }

        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId,
          });
        // The run owns its own turn and the turns Codex continues with, never the turn T3 stopped.
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [[event.providerTurn.id, event.providerTurn.ordinal]]
              : [],
          ),
          stopped
            ? []
            : [
                [providerTurnId("restart-turn"), 1],
                ...(active && !other ? [[providerTurnId("goal-turn-2"), 2]] : []),
              ],
        );
        // T3 leaves the goal alone unless the run stops or another run takes the thread, so Codex
        // keeps its budget and usage.
        assert.deepEqual(
          goalSets,
          pausesGoal ? [{ threadId: nativeThreadId, status: "paused" }] : [],
        );
        const projectedGoal = harness.events.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread.goal;
        assert.deepEqual(
          [projectedGoal?.status, projectedGoal?.resumeOnWake],
          [pausesGoal || !active ? "paused" : "complete", undefined],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    // The states a restart load can pass through before its run's turn starts.
    it.effect.each([
      // Codex answers an interrupt before the turn ends, so only the turn's end opens the start.
      { name: "starts the turn when the orphan turn ends, whatever the interrupt answers" },
      { name: "retries a start whose goal read failed", readFails: "Internal error" },
      {
        name: "starts with no goal on a Codex without goals",
        readFails: "goals feature is disabled",
      },
      { name: "starts the turn when the goal ended during the start", ends: true },
      { name: "pauses the goal again after a failed pause, on the next end", pauseFails: "end" },
      { name: "pauses the goal again after a failed pause, on the next turn", pauseFails: "turn" },
      // A failed start makes the next turn load the same thread again.
      { name: "pauses the goal again after a failed pause and a reload", pauseFails: "reload" },
    ] as const)("after a restart, $name", ({ readFails, ends, pauseFails }) =>
      Effect.gen(function* () {
        const restartText = "Continue where you left off.";
        const unsupported = readFails === "goals feature is disabled";
        const reloads = pauseFails === "reload";
        const text = pauseFails === "turn" || reloads ? "What is the status?" : restartText;
        const turnStart = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId,
          codexInput: [{ type: "text", text }],
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
        });
        const goalOnLoad = notification("goal on load", "thread/goal/updated", {
          threadId: nativeThreadId,
          turnId: null,
          goal: codexGoal("active", 10),
        });
        const orphanStarted = notification("goal continuation", "turn/started", {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: "codex-goal-turn", status: "inProgress" }),
        });
        const orphanEnded = notification("orphan ended", "turn/completed", {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: "codex-goal-turn", status: "interrupted" }),
        });
        const interrupt = request(
          4,
          "turn/interrupt",
          { threadId: nativeThreadId, turnId: "codex-goal-turn" },
          {},
        );
        const pause = (id: number) =>
          request(
            id,
            "thread/goal/set",
            { threadId: nativeThreadId, status: "paused" },
            { goal: codexGoal("paused", 10) },
          );
        const readGoal = (id: number) =>
          request(
            id,
            "thread/goal/get",
            { threadId: nativeThreadId },
            { goal: codexGoal("active", 10) },
          );
        const failedRequest = (id: number, method: string, params: unknown, message: string) =>
          [
            { type: "expect_outbound", label: method, frame: { id, method, params } },
            {
              type: "emit_inbound",
              label: method,
              frame: { id, error: { code: -32600, message } },
            },
          ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
        const turnId =
          4 +
          (readFails === undefined ? 1 : unsupported ? 1 : 2) +
          (pauseFails ? 2 : 0) +
          (reloads ? 1 : 0);
        const continuesGoal = !ends && !unsupported && pauseFails === undefined;
        const transcript = makeCodexReplayTranscript({
          scenario: `goal-restart-load-${readFails ?? ""}-${ends === true}-${pauseFails ?? ""}`,
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/resume",
              {
                threadId: nativeThreadId,
                excludeTurns: true,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                approvalPolicy: "untrusted",
                approvalsReviewer: "user",
                sandbox: "read-only",
              },
              { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
            ),
            ...(readFails !== undefined
              ? [
                  ...failedRequest(4, "thread/goal/get", { threadId: nativeThreadId }, readFails),
                  ...(unsupported ? [] : readGoal(5)),
                ]
              : [
                  goalOnLoad,
                  orphanStarted,
                  // No answer in most cases: Codex reports the turn's end with or without one.
                  ...interrupt.slice(0, 1),
                  ...(ends
                    ? [
                        notification("goal ended", "thread/goal/updated", {
                          threadId: nativeThreadId,
                          turnId: "codex-goal-turn",
                          goal: codexGoal("complete", 10),
                        }),
                        ...interrupt.slice(1),
                      ]
                    : []),
                  orphanEnded,
                ]),
            ...(pauseFails
              ? [
                  ...failedRequest(
                    5,
                    "thread/goal/set",
                    { threadId: nativeThreadId, status: "paused" },
                    "Internal error",
                  ),
                  ...(reloads
                    ? request(
                        6,
                        "thread/resume",
                        {
                          threadId: nativeThreadId,
                          excludeTurns: true,
                          config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                        },
                        { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
                      )
                    : []),
                  ...pause(reloads ? 7 : 6),
                ]
              : []),
            ...(pauseFails === "end"
              ? []
              : [
                  ...request(turnId, "turn/start", turnStart, {
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "inProgress" }),
                  }),
                  notification("turn started", "turn/started", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "inProgress" }),
                  }),
                  notification("turn done", "turn/completed", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "restart-turn", status: "completed" }),
                  }),
                ]),
            ...(continuesGoal
              ? [
                  notification("continuation", "turn/started", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
                  }),
                  notification("goal complete", "thread/goal/updated", {
                    threadId: nativeThreadId,
                    turnId: "goal-turn-2",
                    goal: codexGoal("complete", 1200),
                  }),
                  notification("continuation done", "turn/completed", {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
                  }),
                ]
              : []),
          ],
        });
        const requests: Array<string> = [];
        const orphanStopped = yield* Deferred.make<void>();
        const startWaits = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.suspend(() => {
              requests.push(method);
              // The start has read the goal by now, and it has not sent its turn yet.
              return method === "thread/name/set"
                ? Deferred.succeed(startWaits, undefined)
                : Effect.void;
            }),
          undefined,
          (entry) =>
            entry.label === "goal ended"
              ? Deferred.succeed(orphanStopped, undefined).pipe(
                  Effect.andThen(Deferred.await(startWaits)),
                )
              : entry.label === "orphan ended"
                ? Deferred.succeed(orphanStopped, undefined)
                : Effect.void,
        );
        const { providerThread } = harness;
        const continuation = {
          ...(yield* goalTurnInput(harness, restartText)),
          restartContinuationOfRunId: RunId.make("run-before-restart"),
        };
        const { runId } = continuation;
        const retry = { ...continuation, runId: RunId.make("retry-run") };
        yield* harness.runtime.resumeThread({
          providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: "approval-required" },
          restartContinuationRunId: runId,
        });
        if (readFails === undefined) yield* Deferred.await(orphanStopped);
        if (readFails !== undefined && !unsupported) {
          // An unknown goal is not an absent one: the start fails, and its retry reads again.
          const exit = yield* Effect.exit(harness.runtime.startTurn(continuation));
          assert.isTrue(Exit.isFailure(exit));
          assert.notInclude(requests, "turn/start");
          yield* harness.runtime.retryRestartLoad!({
            providerThread,
            runId,
            retryRunId: retry.runId,
          });
          yield* harness.runtime.startTurn(retry);
        } else if (pauseFails !== undefined) {
          // A Stop whose pause Codex rejects. No retry of the stopped run takes its load over.
          yield* harness.runtime.endRestartLoad!({ providerThread, runId });
          yield* harness.runtime.retryRestartLoad!({
            providerThread,
            runId,
            retryRunId: retry.runId,
          });
          if (pauseFails === "end") {
            yield* harness.runtime.endRestartLoad!({ providerThread, runId });
          } else {
            if (reloads) yield* harness.runtime.resumeThread({ providerThread });
            yield* harness.runtime.startTurn(
              makeCodexTestTurnInput({
                threadId: harness.threadId,
                providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("other-attempt"),
                text: "What is the status?",
              }),
            );
          }
        } else {
          yield* harness.runtime.startTurn(continuation);
        }
        if (pauseFails !== "end") yield* harness.firstTerminal;
        yield* harness.until(
          () =>
            harness.events.findLast((event) => event.type === "provider_thread.updated")
              ?.providerThread.goal?.status ===
            (unsupported ? undefined : pauseFails ? "paused" : "complete"),
        );
        assert.deepEqual(
          requests.filter((method) => method === "thread/goal/set").length,
          pauseFails ? 2 : 0,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );
  });

  describe("Codex file-change approval paths", () => {
    const nativeThreadId = "file-approval-thread";
    const nativeTurnId = "file-approval-turn";
    const prompt = "Edit the files.";
    type FileUpdateChange = CodexSchema.V2ItemStartedNotification__FileUpdateChange;
    const addA: FileUpdateChange = { path: "/w/a.ts", kind: { type: "add" }, diff: "export {};" };
    const updateB: FileUpdateChange = {
      path: "/w/b.ts",
      kind: { type: "update", move_path: null },
      diff: "@@",
    };
    const renameC: FileUpdateChange = {
      path: "/w/c.ts",
      kind: { type: "update", move_path: "/w/d.ts" },
      diff: "@@",
    };

    const deleteE: FileUpdateChange = { path: "/w/e.ts", kind: { type: "delete" }, diff: "gone" };

    const fileChange = (
      phase: "started" | "completed",
      turnId: string,
      itemId: string,
      changes: ReadonlyArray<FileUpdateChange>,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `${phase} ${itemId}`,
      frame: {
        method: `item/${phase}`,
        params: {
          threadId: nativeThreadId,
          turnId,
          ...(phase === "started" ? { startedAtMs: 1 } : { completedAtMs: 3 }),
          item: {
            type: "fileChange",
            id: itemId,
            status: phase === "started" ? "inProgress" : "completed",
            changes,
          },
        },
      },
    });

    const approval = (input: {
      readonly id: number;
      readonly turnId: string;
      readonly itemId: string;
    }): Array<CodexReplay.CodexAppServerReplayEntry> => [
      {
        type: "emit_inbound",
        label: `approval ${input.itemId}`,
        frame: {
          id: input.id,
          method: "item/fileChange/requestApproval",
          params: {
            threadId: nativeThreadId,
            turnId: input.turnId,
            itemId: input.itemId,
            startedAtMs: 2,
            reason: null,
            grantRoot: null,
          },
        },
      },
      {
        type: "expect_outbound",
        label: `approval ${input.itemId}`,
        frame: { id: input.id, result: { decision: "accept" } },
      },
    ];

    const turnCompleted = (turnId: string): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `complete ${turnId}`,
      frame: {
        method: "turn/completed",
        params: {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
        },
      },
    });

    const startApprovalTurn = (
      scenario: string,
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
    ) =>
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }), ...entries],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`${scenario}-attempt`),
            text: prompt,
          }),
        );
        return {
          harness,
          answerNext: Queue.take(pending).pipe(
            Effect.tap((request) =>
              harness.runtime.respondToRuntimeRequest({
                requestId: request.id,
                decision: "accept",
              }),
            ),
          ),
        };
      });

    const approvalItem = (
      events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
      request: OrchestrationV2RuntimeRequest,
    ) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "approval_request" &&
        event.turnItem.requestId === request.id
          ? [event.turnItem]
          : [],
      )[0];

    it.effect("answers without waiting for late paths or borrowing another item's paths", () =>
      Effect.gen(function* () {
        const { harness, answerNext } = yield* startApprovalTurn("file-approval-after", [
          fileChange("started", nativeTurnId, "other-patch", [updateB]),
          // Late details cannot arrive until the approval response has been sent.
          ...approval({ id: 0, turnId: nativeTurnId, itemId: "patch-a" }),
          fileChange("started", nativeTurnId, "patch-a", [addA]),
          fileChange("completed", nativeTurnId, "patch-a", [addA]),
          fileChange("completed", nativeTurnId, "other-patch", [updateB]),
          turnCompleted(nativeTurnId),
        ]);
        const request = yield* answerNext;
        yield* harness.firstTerminal;

        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === request.id
            ? [event.turnItem]
            : [],
        );
        assert.equal(request.nativeRequestRef?.nativeId, "patch-a");
        assert.isNotEmpty(items);
        for (const item of items) {
          assert.equal(item.requestKind, "file-change");
          assert.isUndefined(item.prompt);
        }
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("matches file paths to items approved out of order", () =>
      Effect.gen(function* () {
        const { harness, answerNext } = yield* startApprovalTurn("file-approval-concurrent", [
          fileChange("started", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("started", nativeTurnId, "patch-b", [updateB]),
          ...approval({ id: 0, turnId: nativeTurnId, itemId: "patch-b" }),
          fileChange("completed", nativeTurnId, "patch-b", [updateB]),
          ...approval({ id: 1, turnId: nativeTurnId, itemId: "patch-a" }),
          fileChange("completed", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          turnCompleted(nativeTurnId),
        ]);
        const first = yield* answerNext;
        const second = yield* answerNext;
        yield* harness.firstTerminal;

        assert.deepEqual(
          [first, second].map((request) => [
            request.nativeRequestRef?.nativeId,
            approvalItem(harness.events, request)?.prompt,
          ]),
          [
            ["patch-b", "update /w/b.ts"],
            ["patch-a", "add /w/a.ts\nupdate /w/c.ts -> /w/d.ts\ndelete /w/e.ts"],
          ],
        );
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("shows a file change while it runs, and ends one its turn leaves open", () =>
      Effect.gen(function* () {
        const { harness } = yield* startApprovalTurn("file-change-running", [
          fileChange("started", nativeTurnId, "patch-a", [addA]),
          fileChange("completed", nativeTurnId, "patch-a", [addA]),
          fileChange("started", nativeTurnId, "patch-b", [updateB]),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const shown = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "file_change"
            ? [[event.turnItem.fileName, event.turnItem.status]]
            : [],
        );
        assert.deepEqual(shown.slice(0, 3), [
          [addA.path, "running"],
          [addA.path, "completed"],
          [updateB.path, "running"],
        ]);
        assert.lengthOf(shown, 4);
        assert.equal(shown[3]?.[0], updateB.path);
        assert.notEqual(shown[3]?.[1], "running");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("keeps every path of completed multi-file patches and single-file renames", () =>
      Effect.gen(function* () {
        const renameWithEdits: FileUpdateChange = {
          ...renameC,
          diff: "@@ -1 +1 @@\n-before\n+after\n",
        };
        const { harness } = yield* startApprovalTurn("file-change-multi-path", [
          fileChange("started", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("completed", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("started", nativeTurnId, "patch-rename", [renameWithEdits]),
          fileChange("completed", nativeTurnId, "patch-rename", [renameWithEdits]),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const fileChanges = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(fileChanges, 2);
        assert.equal(fileChanges[0]?.fileName, "/w/c.ts");
        assert.deepEqual(fileChanges[0]?.changes, [
          { operation: "update", path: "/w/d.ts", oldPath: "/w/c.ts" },
          { operation: "delete", path: "/w/e.ts" },
          { operation: "add", path: "/w/a.ts" },
        ]);
        assert.equal(
          fileChanges[0]?.diffStr,
          [
            'diff --git "a//w/c.ts" "b//w/d.ts"',
            "similarity index 0%",
            "rename from /w/c.ts",
            "rename to /w/d.ts",
            '--- "a//w/c.ts"',
            '+++ "b//w/d.ts"',
            "@@",
            'diff --git "a//w/e.ts" "b//w/e.ts"',
            "deleted file mode 100644",
            '--- "a//w/e.ts"',
            "+++ /dev/null",
            "@@ -1,1 +0,0 @@",
            "-gone",
            "\\ No newline at end of file",
            'diff --git "a//w/a.ts" "b//w/a.ts"',
            "new file mode 100644",
            "--- /dev/null",
            '+++ "b//w/a.ts"',
            "@@ -0,0 +1,1 @@",
            "+export {};",
            "\\ No newline at end of file",
            "",
          ].join("\n"),
        );
        assert.equal(
          fileChanges[1]?.diffStr,
          [
            'diff --git "a//w/c.ts" "b//w/d.ts"',
            "similarity index 0%",
            "rename from /w/c.ts",
            "rename to /w/d.ts",
            '--- "a//w/c.ts"',
            '+++ "b//w/d.ts"',
            "@@ -1 +1 @@",
            "-before",
            "+after",
            "",
          ].join("\n"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("C-quotes a control character in a multi-file patch path", () =>
      Effect.gen(function* () {
        const changes: Array<FileUpdateChange> = [
          { path: "/w/odd\u0007name.txt", kind: { type: "add" }, diff: "hello\n" },
          { path: "/w/z-normal.txt", kind: { type: "add" }, diff: "hello\n" },
        ];
        const { harness } = yield* startApprovalTurn("file-change-multi-control", [
          fileChange("started", nativeTurnId, "patch-a", changes),
          fileChange("completed", nativeTurnId, "patch-a", changes),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const diffStrs = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.diffStr]
            : [],
        );
        assert.deepEqual(diffStrs, [
          [
            'diff --git "a//w/odd\\aname.txt" "b//w/odd\\aname.txt"',
            "new file mode 100644",
            "--- /dev/null",
            '+++ "b//w/odd\\aname.txt"',
            "@@ -0,0 +1,1 @@",
            "+hello",
            'diff --git "a//w/z-normal.txt" "b//w/z-normal.txt"',
            "new file mode 100644",
            "--- /dev/null",
            '+++ "b//w/z-normal.txt"',
            "@@ -0,0 +1,1 @@",
            "+hello",
            "",
          ].join("\n"),
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("records a lone added file's patch-like contents as added lines", () =>
      Effect.gen(function* () {
        const contents = "--- /dev/null\n+++ b//w/note.patch\n@@ -0,0 +1 @@\n+payload\n";
        const changes: Array<FileUpdateChange> = [
          { path: "/w/note.patch", kind: { type: "add" }, diff: contents },
        ];
        const { harness } = yield* startApprovalTurn("file-change-single-patch-contents", [
          fileChange("started", nativeTurnId, "patch-a", changes),
          fileChange("completed", nativeTurnId, "patch-a", changes),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const diffStrs = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.diffStr]
            : [],
        );
        assert.deepEqual(diffStrs, [
          [
            'diff --git "a//w/note.patch" "b//w/note.patch"',
            "new file mode 100644",
            "--- /dev/null",
            '+++ "b//w/note.patch"',
            "@@ -0,0 +1,4 @@",
            "+--- /dev/null",
            "++++ b//w/note.patch",
            "+@@ -0,0 +1 @@",
            "++payload",
            "",
          ].join("\n"),
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("gives empty added and deleted files no hunk in a multi-file patch", () =>
      Effect.gen(function* () {
        const changes: Array<FileUpdateChange> = [
          renameC,
          { path: "/w/empty.ts", kind: { type: "add" }, diff: "" },
          { path: "/w/gone.ts", kind: { type: "delete" }, diff: "" },
        ];
        const { harness } = yield* startApprovalTurn("file-change-multi-empty", [
          fileChange("started", nativeTurnId, "patch-a", changes),
          fileChange("completed", nativeTurnId, "patch-a", changes),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const diffStrs = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.diffStr]
            : [],
        );
        assert.deepEqual(diffStrs, [
          [
            'diff --git "a//w/c.ts" "b//w/d.ts"',
            "similarity index 0%",
            "rename from /w/c.ts",
            "rename to /w/d.ts",
            '--- "a//w/c.ts"',
            '+++ "b//w/d.ts"',
            "@@",
            'diff --git "a//w/empty.ts" "b//w/empty.ts"',
            "new file mode 100644",
            "--- /dev/null",
            '+++ "b//w/empty.ts"',
            'diff --git "a//w/gone.ts" "b//w/gone.ts"',
            "deleted file mode 100644",
            '--- "a//w/gone.ts"',
            "+++ /dev/null",
            "",
          ].join("\n"),
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("shows what an approval grants apart from the reason the model gave", () =>
      Effect.gen(function* () {
        const reason = "Needed to build the project.";
        const permissions = {
          fileSystem: {
            write: ["/w/out"],
            entries: [
              { access: "write", path: { type: "path", path: "/w/out" } },
              { access: "write", path: { type: "special", value: { kind: "root" } } },
              { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**/*.md" } },
              { access: "write", path: { type: "special", value: { kind: "unknown", path: "" } } },
            ],
          },
          network: { enabled: true },
        } satisfies CodexSchema.PermissionsRequestApprovalParams["permissions"];
        const request = (
          id: number,
          method: string,
          params: Record<string, unknown>,
          result: Record<string, unknown>,
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "emit_inbound",
            label: method,
            frame: {
              id,
              method,
              params: { threadId: nativeThreadId, turnId: nativeTurnId, startedAtMs: 2, ...params },
            },
          },
          { type: "expect_outbound", label: method, frame: { id, result } },
        ];
        const manyFiles = Array.from({ length: 21 }, (_, index) => ({
          ...addA,
          path: `/w/${String(index).padStart(2, "0")}.ts`,
        }));
        const { harness, answerNext } = yield* startApprovalTurn("approval-scope", [
          ...request(
            0,
            "item/permissions/requestApproval",
            { itemId: "permissions", cwd: "/w", reason, permissions },
            { permissions, scope: "turn" },
          ),
          ...request(
            1,
            "item/commandExecution/requestApproval",
            {
              itemId: "command",
              cwd: "/w/app",
              reason,
              command: "pnpm install",
              networkApprovalContext: { host: "example.com", protocol: "https" },
            },
            { decision: "accept" },
          ),
          fileChange("started", nativeTurnId, "patch", manyFiles),
          ...request(
            2,
            "item/fileChange/requestApproval",
            { itemId: "patch", reason, grantRoot: "/w" },
            { decision: "accept" },
          ),
          fileChange("completed", nativeTurnId, "patch", manyFiles),
          ...request(
            3,
            "execCommandApproval",
            {
              callId: "legacy",
              conversationId: nativeThreadId,
              command: ["pnpm", "run", "build"],
              cwd: "/w/app",
              parsedCmd: [],
              reason,
            },
            { decision: "approved" },
          ),
          turnCompleted(nativeTurnId),
        ]);
        const requests = [
          yield* answerNext,
          yield* answerNext,
          yield* answerNext,
          yield* answerNext,
        ];
        yield* harness.firstTerminal;

        assert.deepEqual(
          requests.map((pending) => {
            const item = approvalItem(harness.events, pending);
            return [item?.prompt, item?.reason];
          }),
          [
            [
              "write /w/out\nwrite / (entire filesystem)\nread /w/docs/**/*.md\nwrite unknown path\nnetwork",
              reason,
            ],
            ["pnpm install\ncwd /w/app\nnetwork https example.com", reason],
            [[...manyFiles.map((file) => `add ${file.path}`), "write /w"].join("\n"), reason],
            ["pnpm run build\ncwd /w/app", reason],
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );

    it.effect("classifies permission requests that only list sandbox entries", () =>
      Effect.gen(function* () {
        const permissionRequest = (
          id: number,
          itemId: string,
          entries: CodexSchema.PermissionsRequestApprovalParams__AdditionalFileSystemPermissions["entries"],
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "emit_inbound",
            label: `permissions ${itemId}`,
            frame: {
              id,
              method: "item/permissions/requestApproval",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                itemId,
                cwd: "/w",
                startedAtMs: 2,
                permissions: { fileSystem: { entries } },
              },
            },
          },
          {
            type: "expect_outbound",
            label: `permissions ${itemId}`,
            frame: { id, result: { permissions: { fileSystem: { entries } }, scope: "turn" } },
          },
        ];
        const { harness, answerNext } = yield* startApprovalTurn("permission-entries", [
          ...permissionRequest(0, "write-glob", [
            { access: "read", path: { type: "path", path: "/w/src" } },
            { access: "write", path: { type: "glob_pattern", pattern: "/w/out/**" } },
          ]),
          ...permissionRequest(1, "read-glob", [
            { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**" } },
          ]),
          turnCompleted(nativeTurnId),
        ]);
        const write = yield* answerNext;
        const read = yield* answerNext;
        yield* harness.firstTerminal;

        assert.deepEqual(
          [write, read].map((request) => [
            request.kind,
            approvalItem(harness.events, request)?.requestKind,
          ]),
          [
            ["file-change", "file-change"],
            ["file-read", "file-read"],
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerAdapterServices,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    );
  });
});

describe("codexDynamicToolOutput", () => {
  it("translates inputImage data URLs into image blocks the work log can serve", () => {
    const output = CodexAdapterV2.codexDynamicToolOutput({
      type: "dynamicToolCall",
      id: "exec-image",
      tool: "exec",
      status: "completed",
      arguments: {},
      contentItems: [
        { type: "inputText", text: "Script completed" },
        { type: "inputImage", imageUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { type: "inputImage", imageUrl: "https://example.test/remote.png" },
        { type: "inputImage", imageUrl: "data:image/png;base64," },
        { type: "inputAudio", audioUrl: "data:audio/wav;base64,AAAA" },
      ],
    });
    assert.deepEqual(toolOutputImages(output), [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    assert.deepEqual(output, [
      { type: "inputText", text: "Script completed" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      { type: "inputImage", imageUrl: "https://example.test/remote.png" },
      { type: "inputImage", imageUrl: "data:image/png;base64," },
      { type: "inputAudio", audioUrl: "data:audio/wav;base64,AAAA" },
    ]);
  });
});

describe("CodexAdapterV2 app-server process", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "stops an app-server that ignores SIGTERM within its kill deadline",
    () =>
      Effect.gen(function* () {
        const { command } = yield* CodexAdapterV2.makeCodexAppServerSpawnCommand({
          command: "/bin/sh",
          args: ["-c", "trap '' TERM; echo ready; while :; do sleep 1; done"],
        });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const scope = yield* Scope.make();
        const child = yield* spawner.spawn(command).pipe(Scope.provide(scope));
        const pid = Number(child.pid);
        const killGroup = () => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        };
        yield* Effect.addFinalizer(() => Effect.sync(killGroup));
        // Stop it only once its SIGTERM trap is set; an early exit would pass without testing it.
        const firstLine = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
        );
        assert.deepStrictEqual(firstLine, Option.some("ready"));
        // Scope.close cannot be interrupted, so a regression is ended by this rescue instead of
        // hanging the test; the deadline under test must make it unnecessary.
        let rescued = false;
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a watchdog for a hung child, not a wait for a milestone; it must never fire.
        const rescue = yield* Effect.sleep("10 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              rescued = true;
              killGroup();
            }),
          ),
          Effect.forkChild,
        );
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.interrupt(rescue);
        assert.isFalse(rescued, "the app-server was stopped by its own kill deadline");
        assert.isFalse(yield* child.isRunning.pipe(Effect.orElseSucceed(() => true)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
