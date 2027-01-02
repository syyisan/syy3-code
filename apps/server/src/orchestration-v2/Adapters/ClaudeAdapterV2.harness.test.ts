// @effect-diagnostics nodeBuiltinImport:off -- fixtures use files
import * as NodePath from "node:path";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as PortScanner from "../../preview/PortScanner.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  ClaudeSdkFrames as F,
  claudeRunnerError,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.testkit.ts";

const layerAdapterTest = AdapterHarness.testLayer();

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const CLAUDE_TEST_RESTART_MODEL_SELECTION: ModelSelection = {
  ...CLAUDE_TEST_MODEL_SELECTION,
  model: "claude-haiku-4-5-20251001",
  options: [{ id: "thinking", value: false }],
};
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["modelCatalog"];
  readonly routeModelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapterV2.ClaudeAdapterV2Options["onSessionInit"];
  readonly onUsageLimits?: ClaudeAdapterV2.ClaudeAdapterV2Options["onUsageLimits"];
  readonly installationGate?: ClaudeAdapterV2.ClaudeAdapterV2Options["installationGate"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly query?: FakeClaudeQueryOptions;
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly backgroundCompaction?: boolean;
}

interface ClaudeTurnOptions {
  readonly attemptId?: RunAttemptId;
  readonly runId?: RunId;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly appThread?: Partial<OrchestrationV2AppThread>;
  readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly createdBy?: ProviderAdapter.ProviderAdapterV2TurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterV2TurnMessage["creationSource"];
}

// A Claude home holding a saved conversation for each id, so resumeThread accepts them.
const savedClaudeHome = Effect.fn("ClaudeAdapterV2.test.savedClaudeHome")(function* (
  ...nativeIds: ReadonlyArray<string>
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-saved-" });
  const projectDir = path.join(configDir, "projects", "-workspace");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  for (const nativeId of nativeIds) {
    yield* fileSystem.writeFileString(
      path.join(projectDir, `${nativeId}.jsonl`),
      `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${nativeId}"}\n`,
    );
  }
  return { CLAUDE_CONFIG_DIR: configDir };
});

const makeClaudeHarness = Effect.fn("ClaudeAdapter.test.makeHarness")(function* (
  options: ClaudeHarnessOptions = {},
) {
  const fileSystem = options.fileSystem ?? (yield* FileSystem.FileSystem);
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: NATIVE_SESSION,
    manual: true,
    ...options.query,
  });

  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
    instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
    environment: options.environment ?? {},
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    ...(options.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
    ...(options.routeModelCatalog === undefined
      ? {}
      : { routeModelCatalog: options.routeModelCatalog }),
    ...(options.onSessionInit === undefined ? {} : { onSessionInit: options.onSessionInit }),
    ...(options.onUsageLimits && { onUsageLimits: options.onUsageLimits }),
    ...(options.installationGate === undefined
      ? {}
      : { installationGate: options.installationGate }),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });

  const threadId = options.threadId ?? ThreadId.make("thread-claude-test");
  const baseModelSelection = options.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION;
  const baseRuntimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    ...CLAUDE_TEST_RUNTIME_POLICY,
    ...options.runtimePolicy,
  });

  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
    promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
    backgroundCompaction: Effect.succeed(options.backgroundCompaction === true),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: options.title ?? "Claude test thread",
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
  });

  let nextOrdinal = 0;
  const buildTurnInput = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const ordinal = opts.providerTurnOrdinal ?? ++nextOrdinal;
      const attemptId = opts.attemptId ?? RunAttemptId.make(`attempt-${threadId}-${ordinal}`);
      const runId = opts.runId ?? RunId.make(`run-${attemptId}`);
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...baseRuntimePolicy,
        ...opts.runtimePolicy,
      });
      const modelSelection = opts.modelSelection ?? baseModelSelection;
      const providerThread = opts.providerThread ?? thread.currentProviderThread();
      const now = yield* DateTime.now;
      const appThread: OrchestrationV2AppThread = {
        ...thread.appThread,
        title: opts.title ?? thread.appThread.title,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        modelSelection,
        activeProviderThreadId: providerThread.id,
        updatedAt: now,
        ...opts.appThread,
      };
      return {
        appThread,
        threadId: appThread.id,
        runId,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread,
        message: {
          createdBy: opts.createdBy ?? "user",
          creationSource: opts.creationSource ?? "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: opts.attachments ?? [],
        },
        modelSelection,
        runtimePolicy: policy,
        ...(opts.nativeThreadHasTurns === undefined
          ? {}
          : { nativeThreadHasTurns: opts.nativeThreadHasTurns }),
        ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
        ...(opts.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: opts.inlineContextLength }),
      } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
    });

  const startTurn = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const input = yield* buildTurnInput(text, opts);
      yield* harness.session.startTurn(input);
      return input;
    });

  const startWakeTurn = (text = "Background task completed.", opts: ClaudeTurnOptions = {}) =>
    startTurn(text, { createdBy: "agent", creationSource: "provider", ...opts });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    text: string,
    opts: {
      readonly messageId?: MessageId;
      readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"];
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
      readonly creationSource?: ProviderAdapter.ProviderAdapterV2TurnMessage["creationSource"];
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly requeuedIfUnread?: boolean;
    } = {},
  ) =>
    harness.session.steerTurn({
      threadId: turn.threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${turn.attemptId}`,
      }),
      ...(opts.requeuedIfUnread === undefined ? {} : { requeuedIfUnread: opts.requeuedIfUnread }),
      message: {
        createdBy: "user",
        creationSource: opts.creationSource ?? "web",
        ...(opts.scheduledTaskId === undefined ? {} : { scheduledTaskId: opts.scheduledTaskId }),
        messageId:
          opts.messageId ??
          MessageId.make(`steer-${turn.attemptId}-${fake.controller.offers().length}`),
        text,
        attachments: opts.attachments ?? [],
      },
      ...(opts.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(continuationChanges);
        while (continuationRequests.length < count) yield* PubSub.take(sub);
        return continuationRequests[count - 1]!;
      }),
    );

  const lastProviderThread = (): OrchestrationV2ProviderThread =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread ??
    thread.currentProviderThread();

  const lastProviderTurn = () => {
    const event = harness.eventsOf("provider_turn.updated").at(-1);
    if (event === undefined) throw new Error("Expected a provider_turn.updated event.");
    return event.providerTurn;
  };

  const publishedRoster = (): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  const finishTurn = (resultText = "Done.") =>
    Effect.gen(function* () {
      const target = harness.terminals().length + 1;
      yield* fake.controller.emitAndWait(F.result({ result: resultText }));
      return yield* awaitTerminal(target);
    });

  return {
    adapter,
    harness,
    runtime: harness.session,
    thread,
    threadId,
    providerThread: thread.currentProviderThread(),
    attachmentsDir,
    claude: fake.controller as FakeClaudeQueryController,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    buildTurnInput,
    startTurn,
    startWakeTurn,
    steerTurn,
    finishTurn,
    awaitTerminal,
    awaitContinuation,
    lastProviderThread,
    lastProviderTurn,
    publishedRoster,
  };
});

type ClaudeHarness = Effect.Success<ReturnType<typeof makeClaudeHarness>>;

const runMcpAppTurn = Effect.fnUntraced(function* (
  overrides?: FakeClaudeQueryOptions["mcp"],
  toolName = "mcp__probe_server__show_weather",
  toolUseResult: unknown = { content: '{"tempC":21}', structuredContent: { tempC: 21 } },
) {
  const mcpRequests: Array<unknown> = [];
  const h = yield* makeClaudeHarness({
    query: {
      mcp: {
        mcpServerStatus: Effect.sync(() => {
          mcpRequests.push("mcpServerStatus");
          return [PROBE_SERVER_STATUS];
        }),
        readMcpResource: ({ server, uri }) =>
          Effect.sync(() => {
            mcpRequests.push({ server, uri });
            return {
              contents: [
                {
                  uri,
                  mimeType: "text/html;profile=mcp-app",
                  text: `<html><body>${server} app</body></html>`,
                },
              ],
            };
          }),
        callMcpTool: (call) =>
          Effect.sync(() => {
            mcpRequests.push(call);
            return { content: [{ type: "text", text: "refreshed" }] };
          }),
        ...overrides,
      },
    },
  });
  yield* h.startTurn("Show the weather");
  yield* h.claude.emitAndWait(F.init({ capabilities: MCP_APP_CAPABILITIES }));
  yield* h.claude.emitAndWait(
    F.assistantToolUse({ id: "weather-app-call", name: toolName, input: { city: "Oslo" } }),
  );
  yield* h.claude.emitAndWait(
    F.toolResult({ toolUseId: "weather-app-call", content: '{"tempC":21}' }, { toolUseResult }),
  );
  yield* h.finishTurn("Shown");
  const item = h.harness
    .eventsOf("turn_item.updated")
    .flatMap((e) => (e.turnItem.type === "dynamic_tool" ? [e.turnItem] : []))
    .at(-1)!;
  assert.equal(item.status, "completed");
  return { h, item, mcpRequests };
});

const PROBE_SERVER_STATUS = {
  name: "probe.server",
  status: "connected",
  tools: [
    { name: "show_weather", _meta: { ui: { resourceUri: "ui://probe/weather.html" } } },
    {
      name: "refresh_weather",
      annotations: { readOnly: true, destructive: false },
      _meta: { ui: { visibility: ["app"] } },
    },
  ],
} satisfies ClaudeSdk.McpServerStatus;

const MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
];

const WAKE_TASK_ID = "bdqirlcyw";

const rosterEvents = (h: ClaudeHarness) =>
  h.harness
    .eventsOf("provider_thread.updated")
    .filter((e) => e.providerThread.id === h.providerThread.id);

const WAKE_TASK_DESCRIPTION = "Background sleep test";
const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
const wakeTaskStarted = F.taskStarted({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  description: WAKE_TASK_DESCRIPTION,
  isBackgrounded: true,
  taskType: "local_bash",
});

const turnOneResult = F.result({ result: "Kicked off the build in the background." });

const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';

const wakeNotification = F.taskNotification({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  summary: WAKE_SUMMARY,
});

const WAKE_ASSISTANT_TEXT = "WAKE_DONE";

const wakeAssistant = F.assistantText(WAKE_ASSISTANT_TEXT);

const wakeTurnInit = F.init();

const wakeResult = F.result({ result: WAKE_ASSISTANT_TEXT, origin: { kind: "task-notification" } });

describe("ClaudeAdapterV2 with the fake query runner", () => {
  it.effect("keeps a command blank when stopped before its input arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Run the check.");
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: "unfinished", name: "Bash", input: {} }),
      );
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      yield* h.awaitTerminal(1);
      const command = h.harness
        .eventsOf("turn_item.updated")
        .findLast(({ turnItem }) => turnItem.type === "command_execution")?.turnItem;
      assert(command?.type === "command_execution");
      assert.equal(command.status, "interrupted");
      assert.equal(command.input, "");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("only marks a restart-cut prompt for resend when Claude did not store it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const h = yield* makeClaudeHarness({ environment });
      yield* h.startTurn("Run the check.");
      const { providerTurn } = yield* h.harness.awaitEventOf(
        "provider_turn.updated",
        ({ providerTurn }) => providerTurn.status === "running",
      );
      const nativeTurnKept = h.runtime.nativeTurnKept;
      const nativeTurnId = providerTurn.nativeTurnRef?.nativeId;
      assert(nativeTurnKept !== undefined && typeof nativeTurnId === "string");
      const kept = nativeTurnKept({ providerThread: h.lastProviderThread(), nativeTurnId });
      assert.isFalse(yield* kept);
      const transcriptPath = path.join(
        environment.CLAUDE_CONFIG_DIR,
        "projects",
        "-workspace",
        `${NATIVE_SESSION}.jsonl`,
      );
      yield* fileSystem.writeFileString(
        transcriptPath,
        `${encodeJsonString({ type: "user", uuid: h.claude.promptUuid(0) })}\n`,
        { flag: "a" },
      );
      assert.isTrue(yield* kept);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: `18386`
  it.effect("asks for the user only while a call Claude Code blocked still stands", () =>
    Effect.gen(function* () {
      const block = [
        F.assistantToolUse({ id: "deploy", name: "Bash", input: { command: "deploy" } }),
        F.permissionDenied("Bash", "deploy", "Deploys to production"),
        F.toolResult({ toolUseId: "deploy", content: "Denied.", isError: true }),
      ];
      const call = (name: string, input: Record<string, unknown>, isError = false) => [
        F.assistantToolUse({ id: "next", name, input }),
        F.toolResult({ toolUseId: "next", content: "Result.", isError }),
      ];
      const outcome = Effect.fnUntraced(function* (h: ClaudeHarness, terminals = 1) {
        const terminal = yield* h.awaitTerminal(terminals);
        const notices = new Map(
          h.harness
            .eventsOf("turn_item.updated")
            .flatMap(({ turnItem }) =>
              turnItem.type === "system_notice" ? [[turnItem.id, turnItem.level]] : [],
            ),
        );
        assert(terminal.status === "completed");
        const asks = terminal.permissionDenied === true;
        return `${asks ? "asks" : "done"}: ${[...notices.values()].join(", ")}`;
      });

      const send = "mcp__t3-code__send_to_user";
      for (const [next, expected] of [
        // Telling the user about the block is not a way past it.
        [call(send, { message: "Blocked." }), "asks: warning"],
        // T3 declines every plan Claude presents, but a plan it captured is a result.
        [call("ExitPlanMode", { plan: "# Plan" }, true), "done: info"],
        [call("ExitPlanMode", {}, true), "asks: warning"],
      ] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Deploy it.");
            const [toolUse] = next[0]!.type === "assistant" ? next[0]!.message.content : [];
            if (toolUse?.type === "tool_use" && toolUse.name === "ExitPlanMode") {
              yield* h.claude.requestToolPermission({
                toolName: toolUse.name,
                toolInput: toolUse.input as Record<string, unknown>,
                toolUseID: toolUse.id,
              });
            }
            yield* h.claude.emitAll([...block, ...next, F.result()]);
            assert.equal(yield* outcome(h), expected);
          }),
        );
      }

      // The user's own steer answers the blocks before it, not one after it.
      for (const blockedAgain of [false, true]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const turn = yield* h.startTurn("Deploy it.");
            for (const frame of block) yield* h.claude.emitAndWait(frame);
            yield* h.steerTurn(turn, "Skip the deploy.");
            yield* h.claude.emitAll([
              ...(blockedAgain ? block : [F.commandLifecycle(h.claude.promptUuid(1), "started")]),
              F.result({ userMessageUuid: h.claude.promptUuid(1) }),
            ]);
            assert.equal(yield* outcome(h), blockedAgain ? "asks: warning" : "done: info");
          }),
        );
      }

      // A steer Claude never got answers nothing.
      yield* Effect.scoped(
        Effect.gen(function* () {
          let failOffer = false;
          const h = yield* makeClaudeHarness({
            query: {
              onOffer: () =>
                failOffer ? Effect.fail(claudeRunnerError("offer", "rejected offer")) : Effect.void,
            },
          });
          const turn = yield* h.startTurn("Deploy it.");
          for (const frame of block) yield* h.claude.emitAndWait(frame);
          failOffer = true;
          yield* Effect.flip(h.steerTurn(turn, "Skip the deploy."));
          yield* h.claude.emitAll([F.result()]);
          assert.equal(yield* outcome(h), "asks: warning");
        }),
      );

      // A wake's call blocked after the user's next message started is not that message's block.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Run the build in the background.");
          yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
          yield* h.awaitTerminal(1);
          yield* h.claude.emitAll([wakeNotification, wakeTurnInit, block[0]!]);
          yield* h.awaitContinuation(1);
          yield* h.startTurn("What is the status?", { providerTurnOrdinal: 2 });
          yield* h.claude.emitAll([
            block[1]!,
            F.result({ userMessageUuid: h.claude.promptUuid(1) }),
          ]);
          assert.equal(yield* outcome(h, 2), "done: ");
        }),
      );

      // A background agent and a wake can both be blocked while no run is attached.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Run the build in the background.");
          yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
          yield* h.awaitTerminal(1);
          yield* h.claude.emitAndWait(F.permissionDenied("Bash", "agent-deploy", "No", "agent"));
          const notice = yield* h.harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "system_notice",
          );
          assert.isTrue(notice.sessionScoped);
          // Its retry shares the row.
          yield* h.claude.emitAndWait(F.permissionDenied("Bash", "agent-retry", "No", "agent"));
          yield* h.claude.emitAll([wakeNotification, wakeTurnInit, ...block]);
          yield* h.awaitContinuation(1);
          yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
          yield* h.claude.emitAll([wakeAssistant, wakeResult]);
          assert.equal(yield* outcome(h, 2), "asks: info, warning");
        }),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "429 long context credits error is not a limit",
      status: 429,
      seconds: 0,
      proxy: false,
      sdkResetSeconds: 3600,
      result:
        "API Error: Request rejected (429) · Usage credits are required for long context requests. (retry after 2s)",
    },
    {
      name: "429 credits-only model is not a limit",
      status: 429,
      seconds: 0,
      proxy: false,
      sdkResetSeconds: 3600,
      apiError: "model_requires_usage_credits",
      result: "Fable 5.2 requires usage credits. Switch to another model to continue.",
    },
    {
      name: "429 credits frame keeps an earlier limit",
      status: 429,
      seconds: 3600,
      proxy: true,
      sdkResetSeconds: 3600,
      creditsFrame: true,
      result:
        "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.",
    },
  ])("tells missing credits from a usage limit: $name", (row) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const now = yield* DateTime.now;
      yield* h.startTurn("Continue.");
      const resultText = row.result;
      yield* h.claude.emitAll([
        F.rateLimit({
          status: "rejected",
          rateLimitType: "five_hour",
          resetsAt: DateTime.toEpochMillis(now) / 1000 + row.sdkResetSeconds,
        }),
        ...("creditsFrame" in row
          ? [
              F.rateLimit({
                status: "rejected",
                rateLimitType: "five_hour",
                errorCode: "credits_required",
              }),
            ]
          : []),
        F.assistantError(row.proxy ? "rate_limit" : "server_error", { text: resultText }),
        {
          ...F.result({
            result: resultText,
            terminalReason: "api_error",
            isError: true,
            apiErrorStatus: row.status,
          }),
          ...("apiError" in row ? { api_error: row.apiError } : {}),
        },
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(
        terminal.failure.class,
        row.seconds > 0 || row.proxy ? "usage_limit" : "provider_error",
      );
      if (row.seconds > 0) {
        const reset = DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(now) + row.seconds * 1_000),
        );
        assert.equal(terminal.failure.resetAt, reset);
      } else {
        assert.equal(terminal.failure.resetAt, row.proxy ? null : undefined);
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("tells a safeguard refusal apart from a passing API error", () =>
    Effect.gen(function* () {
      const failureOf = (result: string, stopReason: "refusal" | "stop_sequence") =>
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Continue.");
          yield* h.claude.emit({
            ...F.result({ result, isError: true, terminalReason: "api_error" }),
            stop_reason: stopReason,
          } as ClaudeSdk.SDKMessage);
          const terminal = yield* h.awaitTerminal(1);
          if (terminal.status !== "failed") return assert.fail(`turn ended ${terminal.status}`);
          const { message: _, ...failure } = terminal.failure;
          return failure;
        });
      const refused = yield* failureOf(
        "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
        "refusal",
      );
      const passing = yield* failureOf("API Error: Connection error.", "stop_sequence");
      assert.notDeepEqual(refused, passing);
      assert.equal(refused.code, "refusal");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([true, false])(
    "only confirms interrupted steers with a complete receipt (tail starts on a line boundary: %s)",
    (atBoundary) =>
      Effect.gen(function* () {
        const environment = yield* savedClaudeHome(NATIVE_SESSION);
        const h = yield* makeClaudeHarness({ environment });
        const turn = yield* h.startTurn("Review the change");
        const root = h.claude.promptUuid(0);
        yield* h.claude.emitAndWait(F.assistantText("Reviewing.", { userMessageUuids: [root] }));
        const recorded = MessageId.make("recorded");
        const queued = MessageId.make("queued");
        yield* h.steerTurn(turn, "Include the tests", { messageId: recorded });
        yield* h.steerTurn(turn, "Check the docs", { messageId: queued });
        const fs = yield* FileSystem.FileSystem;
        const steer = h.claude.promptUuid(1);
        const receipt = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: steer,
          deliveryId: "delivery-1",
          reason: "absorbed_mid_turn",
        });
        const prefix = encodeJsonString({
          type: "attachment",
          attachment: { type: "queued_command", source_uuid: steer, delivery_id: "delivery-1" },
        });
        const cancelled = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: h.claude.promptUuid(2),
          reason: "cancelled",
        });
        // A one-byte indent puts the cut inside a line whose suffix still parses as JSON.
        const tail = `${receipt}\n${cancelled}\n`.padEnd(2 * 1024 * 1024);
        yield* fs.writeFileString(
          NodePath.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${prefix}\n${atBoundary ? "" : " "}${tail}`,
        );
        // A restarted server asks the same record through the adapter, with no session open.
        const providerTurnId = h.lastProviderTurn().id;
        assert.deepEqual(
          yield* h.adapter.readSteers!({
            cwd: null,
            providerThread: h.providerThread,
            steers: [recorded, queued].map((messageId) => ({ providerTurnId, messageId })),
          }),
          atBoundary ? [recorded] : [],
        );
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        const { message, ...resume } = yield* h.buildTurnInput("");
        yield* h.runtime.resumeTurn!({ ...resume, messageId: message.messageId });
        yield* h.finishTurn("Tests included.");
        const statuses = new Map(
          h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        );
        assert.equal(statuses.get(recorded), atBoundary ? "completed" : "cancelled");
        assert.equal(statuses.get(queued), "cancelled");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a stalled transcript open cannot block Stop or the next turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        environment: yield* savedClaudeHome(NATIVE_SESSION),
        fileSystem: {
          ...fs,
          open: (path, options) =>
            path.endsWith(`${NATIVE_SESSION}.jsonl`)
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.uninterruptible,
                  Effect.andThen(fs.open(path, options)),
                )
              : fs.open(path, options),
        },
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const turn = yield* h.startTurn("Review the change");
      yield* h.steerTurn(turn, "Include the tests");
      yield* h.harness.awaitEventOf("steer.updated", (event) => event.status === "pending");
      const stop = yield* h.runtime
        .interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("1 second");
      assert.equal(h.harness.terminals()[0]?.status, "interrupted");
      yield* Fiber.join(stop);
      assert.equal(h.harness.eventsOf("steer.updated").at(-1)?.status, "cancelled");
      yield* h.startTurn("Continue");
      assert.equal((yield* h.finishTurn()).status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["closed", "live"] as const)(
    "confirms an absorbed steer when a retry-budget stop fails the turn (%s)",
    (mode) =>
      Effect.gen(function* () {
        const environment = yield* savedClaudeHome(NATIVE_SESSION);
        const interruptSent = yield* Deferred.make<void>();
        const h = yield* makeClaudeHarness({
          environment,
          query: {
            closeEndsStream: mode === "closed",
            onInterrupt: () => Deferred.succeed(interruptSent, undefined).pipe(Effect.asVoid),
          },
        });
        const turn = yield* h.startTurn("Review the change");
        const recorded = MessageId.make("recorded");
        const queued = MessageId.make("queued");
        yield* h.steerTurn(turn, "Include the tests", { messageId: recorded });
        yield* h.steerTurn(turn, "Check the docs", { messageId: queued });
        const fs = yield* FileSystem.FileSystem;
        const receipt = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: h.claude.promptUuid(1),
          deliveryId: "delivery-1",
          reason: "absorbed_mid_turn",
        });
        yield* fs.writeFileString(
          NodePath.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${receipt}\n`,
        );
        yield* h.claude.emit(F.apiRetry({ attempt: 1, errorStatus: 503, error: "server_error" }));
        yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "error" && e.turnItem.status === "running",
        );
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(interruptSent);
        if (mode === "live") {
          yield* h.claude.emit(F.result({ result: "" }));
        }
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.code, "api_error_503");
        const statuses = new Map(
          h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        );
        assert.equal(statuses.get(recorded), "completed");
        assert.equal(statuses.get(queued), mode === "live" ? "cancelled" : "pending");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("hands an MCP app Claude's images as MCP image blocks", () =>
    Effect.gen(function* () {
      const claudeResult = {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/webp", data: "UklGRg==" } },
          { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
          { type: "image", data: "iVBORw==", mimeType: "image/png" },
          { type: "text", text: '{"path":"/"}' },
        ],
        structuredContent: { path: "/" },
      };
      const { item } = yield* runMcpAppTurn({}, undefined, claudeResult);
      assert.deepInclude(item.output, {
        result: {
          ...claudeResult,
          content: [
            { type: "image", data: "UklGRg==", mimeType: "image/webp" },
            ...claudeResult.content.slice(1),
          ],
        },
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { when: "before any reply", resumes: true },
    { when: "while a prompt hook runs", resumes: false },
    { when: "before any reply, with a steer", resumes: false },
    { when: "during /compact", resumes: false },
  ] as const)("a turn stopped $when is a rollback point: $resumes", ({ when, resumes }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const h = yield* makeClaudeHarness({ environment });
      const input = yield* h.startTurn(when === "during /compact" ? "/compact" : "Write an essay.");
      const prompt = h.claude.promptUuid(0);
      yield* h.claude.emitAndWait(F.commandLifecycle(prompt, "started"));
      if (when === "before any reply, with a steer") yield* h.steerTurn(input, "Keep it short.");
      // Claude stores a started prompt only once its UserPromptSubmit hooks finish.
      if (when !== "while a prompt hook runs") {
        yield* fileSystem.writeFileString(
          path.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${encodeJsonString({ type: "user", uuid: prompt, parentUuid: null })}\n`,
          { flag: "a" },
        );
      }
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");

      const stopped = h.lastProviderTurn();
      const rollback = h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-stopped"),
          appRunOrdinal: 1,
          providerTurn: stopped,
          message: { ...input.message, role: "user" },
        },
        providerThreadTurns: [stopped, { ...stopped, id: ProviderTurnId.make("next"), ordinal: 2 }],
      });
      if (!resumes) {
        assert.instanceOf(
          yield* Effect.flip(rollback),
          ProviderAdapter.ProviderAdapterRollbackThreadError,
        );
        return;
      }
      const { providerThread } = yield* rollback;
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, prompt);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("rollback and fork to a finished /compact keep the compaction", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: { onForkSession: () => Effect.succeed({ sessionId: "forked-at-compact" }) },
      });
      const compactOutput = "00000000-0000-4000-8000-000000000649";
      const echo = (output: string, uuid: string, command?: string) =>
        F.raw({
          type: "user",
          message: {
            role: "user",
            content: `<local-command-stdout>${output}</local-command-stdout>`,
          },
          parent_tool_use_id: null,
          isReplay: true,
          uuid,
          session_id: NATIVE_SESSION,
          ...(command === undefined ? {} : { local_command_run: { command, args: "" } }),
        });
      yield* h.startTurn("Plan the work.");
      yield* h.claude.emitAndWait(F.assistantText("Planned."));
      yield* h.finishTurn("Planned.");
      const planned = h.lastProviderTurn();
      const input = yield* h.startTurn("/compact", { providerTurnOrdinal: 2 });
      yield* h.claude.emitAll([
        F.compactBoundary({ trigger: "manual", pre_tokens: 1500, post_tokens: 400 }),
        // A model change during the compaction echoes its own output.
        echo("Set model to Haiku", "00000000-0000-4000-8000-000000000650"),
        echo("Compacted ", compactOutput, "compact"),
        F.result({ result: "", numTurns: 0, localCommand: "compact" }),
      ]);
      yield* h.awaitTerminal(2);
      const compacted = h.lastProviderTurn();
      const turns = [
        planned,
        compacted,
        { ...compacted, id: ProviderTurnId.make("next"), ordinal: 3 },
      ];
      const message = { ...input.message, role: "user" as const };

      const { providerThread } = yield* h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-compact"),
          appRunOrdinal: 2,
          providerTurn: compacted,
          message,
        },
        providerThreadTurns: turns,
      });
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, compactOutput);

      yield* h.runtime.forkThread({
        sourceProviderThread: h.lastProviderThread(),
        sourceProviderTurns: turns,
        providerTurnId: compacted.id,
        targetThreadId: ThreadId.make("thread-claude-fork-at-compact"),
        message,
      });
      assert.equal(h.claude.forkCalls()[0]?.options.upToMessageId, compactOutput);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { reason: "completed", status: "completed" },
    // A cancelled approval, once Claude has read both steers.
    { reason: "aborted_tools", status: "interrupted" },
  ] as const)("continues past an abort for an unread steer, ends $status", ({ reason, status }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "First steer", { messageId: MessageId.make("message-first") });
      yield* h.steerTurn(turn, "Second steer", { messageId: MessageId.make("message-second") });
      const prompt = h.claude.promptUuid(0);
      const first = h.claude.promptUuid(1);
      const second = h.claude.promptUuid(2);
      yield* h.claude.emitAll([
        F.result({ result: "Built.", userMessageUuid: prompt }),
        F.commandLifecycle(first, "started"),
        F.result({ result: "", terminalReason: "aborted_streaming", userMessageUuid: first }),
        F.commandLifecycle(second, "started"),
        F.assistantText("Second steer reply."),
        F.result({ result: "", terminalReason: reason, userMessageUuid: second }),
      ]);
      assert.equal((yield* h.awaitTerminal(1)).status, status);
      assert.include(h.harness.assistantText(), "Second steer reply.");
      assert.deepEqual(
        h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        [
          ["message-first", "pending"],
          ["message-second", "pending"],
          ["message-first", "completed"],
          ["message-second", "completed"],
        ],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("marks a running task awaited while the session is stuck on another message", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        query: {
          mcp: {
            mcpServerStatus: Effect.succeed([
              {
                name: "probe.server",
                status: "connected",
                tools: [
                  {
                    name: "show_weather",
                    _meta: { ui: { resourceUri: "ui://probe/weather.html" } },
                  },
                ],
              },
            ]),
            readMcpResource: () =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(claudeRunnerError("readMcpResource", "unavailable"))),
              ),
          },
        },
      });
      yield* h.startTurn("Run tests and show the weather.");
      yield* h.claude.emitAndWait(
        F.init({
          capabilities: [
            "mcp_tool_ui_meta_v1",
            "mcp_read_resource_v1",
            "mcp_call_result_not_for_model_v1",
          ],
        }),
      );
      yield* h.claude.emitAndWait(
        F.bgTasksChanged([
          { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Run tests" },
        ]),
      );
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: "app-call", name: "mcp__probe_server__show_weather", input: {} }),
      );
      yield* h.claude.emit(
        F.toolResult(
          { toolUseId: "app-call", content: "{}" },
          { toolUseResult: { content: "{}", structuredContent: {} } },
        ),
      );
      yield* Deferred.await(reading);

      const waiting = yield* h.runtime.awaitBackgroundTasks!({
        providerThread: h.providerThread,
        taskIds: [WAKE_TASK_ID],
        awaited: true,
      }).pipe(Effect.timeoutOption("15 seconds"), Effect.forkScoped);
      yield* TestClock.adjust("15 seconds");
      const answer = yield* Fiber.join(waiting);
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(answer, Option.some({ matched: [WAKE_TASK_ID] }));

      yield* h.harness.awaitMatchingEvent(() =>
        rosterEvents(h).some((event) =>
          event.providerThread.pendingBackgroundTasks?.some((task) => task.awaited === true),
        ),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "default unset",
      autoCompactWindow: "",
      model: "claude-sonnet-4-6",
      maxTokens: 200_000,
      threshold: undefined,
    },
    {
      name: "explicit window",
      autoCompactWindow: "150000",
      model: "claude-sonnet-4-6",
      maxTokens: 150_000,
      threshold: 117_000,
    },
    {
      name: "project settings override",
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":400000}',
      maxTokens: 400_000,
      threshold: 367_000,
    },
    {
      name: "disabled via env",
      autoCompactWindow: "400000",
      model: "claude-opus-5-5",
      environment: { DISABLE_AUTO_COMPACT: "1" },
      maxTokens: 1_000_000,
      threshold: undefined,
    },
  ])("ignores stale snapshots after compaction and reports autoCompactThreshold ($name)", (row) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      if ("userSettings" in row && row.userSettings !== undefined) {
        yield* fileSystem.writeFileString(path.join(home, "settings.json"), row.userSettings);
      }
      if ("projectSettings" in row && row.projectSettings !== undefined) {
        yield* fileSystem.makeDirectory(path.join(project, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(project, ".claude", "settings.json"),
          row.projectSettings,
        );
      }
      const h = yield* makeClaudeHarness({
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          autoCompactWindow: row.autoCompactWindow,
          homePath: home,
        },
        ...("environment" in row ? { environment: row.environment } : {}),
        runtimePolicy: { cwd: project },
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model: row.model },
      });
      yield* h.startTurn("Continue.");
      const usage = {
        input_tokens: 1_000,
        output_tokens: 75,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      };
      yield* h.claude.emitAll([
        F.assistantText("Working.", { messageId: "msg_fallback", usage }),
        F.compactBoundary({ trigger: "auto", pre_tokens: 1_075, post_tokens: 400 }),
        F.assistantText("Working.", { messageId: "msg_fallback", usage }),
        F.assistantText("After.", {
          messageId: "msg_after",
          usage: {
            input_tokens: 450,
            output_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);
      const tokenUsages = h.harness
        .eventsOf("provider_turn.updated")
        .flatMap((e) => (e.providerTurn.tokenUsage ? [e.providerTurn.tokenUsage] : []));
      assert.deepEqual(
        tokenUsages.map((u) => u.usedTokens),
        [1_075, 400, 460],
      );
      assert.deepEqual(
        tokenUsages.map((u) => u.maxTokens),
        [row.maxTokens, row.maxTokens, row.maxTokens],
      );
      assert.deepEqual(
        tokenUsages.map((u) => u.autoCompactThreshold),
        [row.threshold, row.threshold, row.threshold],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("measures a subagent's context against its own model's auto-compact window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        encodeJsonString({
          autoCompactWindow: 400_000,
          modelSettings: { "claude-haiku-5-5": { autoCompactWindow: 150_000 } },
        }),
      );
      const model = "claude-opus-5-5";
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model },
      });
      yield* h.startTurn("Use two subagents.");
      yield* h.claude.emitAll(
        [model, "claude-haiku-5-5"].flatMap((subagentModel) => [
          F.taskStarted({
            taskId: subagentModel,
            toolUseId: `toolu_${subagentModel}`,
            subagentType: "general-purpose",
            taskType: "local_agent",
          }),
          F.assistantText("Working.", {
            model: subagentModel,
            parentToolUseId: `toolu_${subagentModel}`,
          }),
        ]),
      );
      yield* h.finishTurn();
      assert.deepEqual(
        h.harness
          .eventsOf("provider_thread.updated")
          .flatMap((e) =>
            e.providerThread.ownerNodeId !== null && e.providerThread.contextUsage != null
              ? [e.providerThread.contextUsage.maxTokens]
              : [],
          ),
        [400_000, 150_000],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { progress: "none", expectedHeadAfterInterrupt: "00000000-0000-4000-8000-000000025510" },
    { progress: "stream_start", expectedHeadAfterInterrupt: undefined },
    { progress: "assistant", expectedHeadAfterInterrupt: undefined },
    { progress: "compact_boundary", expectedHeadAfterInterrupt: undefined },
  ] as const)(
    "interrupted turn after rollback (progress=$progress) updates resumeSessionAt",
    ({ progress, expectedHeadAfterInterrupt }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const pinnedHead = "00000000-0000-4000-8000-000000025510";
        const pinnedThread: OrchestrationV2ProviderThread = {
          ...h.providerThread,
          nativeConversationHeadRef: {
            driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
            nativeId: pinnedHead,
            strength: "weak",
          },
        };
        yield* h.startTurn("Run sleep 60.", {
          providerThread: pinnedThread,
          providerTurnOrdinal: 2,
          nativeThreadHasTurns: true,
        });
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, pinnedHead);
        if (progress === "stream_start") {
          yield* h.claude.emitAndWait(
            F.streamDelta({
              type: "message_start",
              message: {
                id: "stream-after-rollback",
                usage: { input_tokens: 100, output_tokens: 0 },
              },
            }),
          );
          yield* h.harness.awaitEventOf(
            "provider_turn.updated",
            (event) => event.providerTurn.tokenUsage !== undefined,
          );
        } else if (progress === "assistant") {
          yield* h.claude.emitAll([
            F.assistantText("Noted. Running sleep."),
            F.assistantText("Still running."),
          ]);
          yield* h.harness.awaitEventOf(
            "message.updated",
            (event) => event.message.text === "Still running.",
          );
        } else if (progress === "compact_boundary") {
          yield* h.claude.emitAndWait(
            F.compactBoundary({ trigger: "auto", pre_tokens: 1500, post_tokens: 400 }),
          );
          yield* h.harness.awaitEventOf(
            "turn_item.updated",
            (event) =>
              event.turnItem.type === "compaction" && event.turnItem.status === "completed",
          );
        }
        if (progress !== "none") {
          const midTurnThread = h.lastProviderThread();
          assert.isNull(midTurnThread.nativeConversationHeadRef);
          assert.equal(midTurnThread.status, "active");
        }
        const activeTurn = yield* h.harness.awaitEventOf("provider_turn.updated");
        yield* h.runtime.interruptTurn({
          providerThread: pinnedThread,
          providerTurnId: activeTurn.providerTurn.id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        const afterInterrupt = h.lastProviderThread();
        assert.equal(
          afterInterrupt.nativeConversationHeadRef?.nativeId,
          expectedHeadAfterInterrupt,
        );

        yield* h.startTurn("What is the secret word?", {
          providerThread: afterInterrupt,
          providerTurnOrdinal: 3,
          nativeThreadHasTurns: true,
        });
        assert.equal(h.claude.processCount(), 2);
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, expectedHeadAfterInterrupt);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.skipIf(process.getuid === undefined)(
    "streams a running command's output from the temp folder Claude's user settings name",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-tmpdir-" });
        const tasks = path.join(
          home,
          "tmp",
          `claude-${process.getuid?.()}`,
          "project",
          "session-live",
          "tasks",
        );
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(path.join(tasks, "task-live.output"), "step 1\n");
        yield* fileSystem.writeFileString(
          path.join(home, "settings.json"),
          encodeJsonString({ env: { TMPDIR: path.join(home, "tmp") } }),
        );
        const h = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
          environment: { TMPDIR: path.join(home, "inherited") },
        });
        yield* h.startTurn("Build it.");
        yield* h.claude.emitAll([
          F.assistantToolUse({ id: "toolu_live", name: "Bash", input: { command: "make" } }),
          F.taskStarted({
            taskId: "task-live",
            toolUseId: "toolu_live",
            description: "Build",
            isBackgrounded: false,
            taskType: "local_bash",
            sessionId: "session-live",
          }),
        ]);
        const output = yield* h.harness.awaitEventOf("command_output.delta");
        assert.equal(output.chunk, "step 1\n");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerAdapterTest),
      ),
  );

  it.effect("holds skill hooks only for the process that ran a skill with its own hooks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-hooks-" });
      const hooks = "hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks: []\n";
      for (const [name, frontmatter] of [
        ["plain", ""],
        ["forked", `context: fork\n${hooks}`],
        ["guard", hooks],
      ] as const) {
        const dir = path.join(homePath, "skills", name);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\n${frontmatter}---\nReply ready.\n`,
        );
      }
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
        runtimePolicy: { cwd: homePath },
        modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION,
      });
      for (const [prompt, held] of [
        ["$plain", false],
        ["$forked", false],
        ["/guard", true],
        ["Thanks", true],
      ] as const) {
        yield* h.startTurn(prompt);
        yield* h.finishTurn();
        // Claude keeps the hooks it loaded, whatever happens to the file afterwards.
        if (held) yield* fs.remove(path.join(homePath, "skills"), { recursive: true, force: true });
        assert.equal(yield* h.runtime.holdsSkillHooks!, held, prompt);
        // Moving to a compacted copy closes the process, so the guard would be gone.
        assert.equal(
          yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
          held,
          prompt,
        );
      }
      // Hooks are not work: they must not keep the thread from settling or detaching.
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("asks for an MCP App's tool call between turns with a session-owned card", () =>
    Effect.gen(function* () {
      const calling = yield* Deferred.make<void>();
      const finishCall = yield* Deferred.make<void>();
      const { h } = yield* runMcpAppTurn({
        callMcpTool: () =>
          Deferred.succeed(calling, undefined).pipe(
            Effect.andThen(Deferred.await(finishCall)),
            Effect.as({ content: [{ type: "text", text: "refreshed" }] }),
          ),
      });
      const call = yield* h.runtime
        .mcpApps!.callTool({
          providerThread: h.providerThread,
          server: "probe.server",
          tool: "refresh_weather",
          arguments: {},
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(calling);
      const asked = yield* h.claude
        .requestElicitation({
          serverName: "probe.server",
          message: "Refresh now?",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        })
        .pipe(Effect.forkScoped);
      const request = yield* h.harness.awaitRequest((r) => r.kind === "mcp-elicitation");
      assert.isNull(request.providerTurnId);
      const card = yield* h.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "approval_request",
      );
      assert.deepInclude(card.turnItem, { runId: null, prompt: "Refresh now?" });
      assert.isTrue(yield* h.runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
      yield* h.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "accept" });
      assert.deepEqual(yield* Fiber.join(asked), { action: "accept", content: {} });
      yield* Deferred.succeed(finishCall, undefined);
      yield* Fiber.join(call);
      assert.isFalse(yield* h.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("reverting a refused message during background work", () => {
    const reply = "00000000-0000-4000-8000-00000000a001";
    const transcriptLine = (type: "user" | "assistant", uuid: string, text: string) =>
      `${encodeJsonString({ type, uuid, message: { role: type, content: [{ type: "text", text }] } })}\n`;
    const keptTurn = transcriptLine("assistant", reply, "Started.");
    const setup = Effect.fnUntraced(function* (transcript = keptTurn) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-revert-" });
      const projectDir = path.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const h = yield* makeClaudeHarness({ environment: { CLAUDE_CONFIG_DIR: configDir } });
      yield* h.startTurn("Start the build in the background.");
      yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.claude.emitAndWait(F.assistantText("Started.", { uuid: reply }));
      yield* h.finishTurn();
      yield* fileSystem.writeFileString(
        path.join(projectDir, `${NATIVE_SESSION}.jsonl`),
        transcript,
      );
      return { h, turn: h.lastProviderTurn() };
    });
    const sendRefused = (h: ClaudeHarness, providerThread: OrchestrationV2ProviderThread) =>
      h
        .startTurn("Refused", {
          providerThread,
          modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION,
        })
        .pipe(Effect.flip);
    const revert = (
      h: ClaudeHarness,
      providerTurn: ReturnType<ClaudeHarness["lastProviderTurn"]>,
      providerThread: OrchestrationV2ProviderThread,
      restoreFiles = false,
    ) =>
      h.runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-revert"),
          appRunOrdinal: 1,
          providerTurn,
        },
        providerThreadTurns: [providerTurn],
        restoreFiles,
      });

    it.effect("keeps the process, and later updates keep the reverted run's place", () =>
      Effect.gen(function* () {
        const { h, turn } = yield* setup();
        const refusedThread = {
          ...h.lastProviderThread(),
          status: "error" as const,
          lastRunOrdinal: 2,
        };
        yield* sendRefused(h, refusedThread);

        const { providerThread } = yield* revert(h, turn, refusedThread);
        assert.equal(providerThread.status, "idle");
        assert.isTrue(providerThread.rollbackKeptBackgroundWork);
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: "second-job",
            toolUseId: "second-job-tool",
            isBackgrounded: true,
            taskType: "local_bash",
          }),
        );
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.pendingBackgroundTasks?.length === 2,
        );
        assert.equal(h.lastProviderThread().lastRunOrdinal, 1);
        assert.isTrue(h.lastProviderThread().rollbackKeptBackgroundWork);

        yield* h.startTurn("How is the build?", { providerThread });
        assert.equal(h.claude.processCount(), 1);
      }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect.each([
      { name: "files are restored next", restoreFiles: true },
      { name: "Claude received a later message it has not written yet", delivered: true },
      {
        name: "Claude's transcript goes past the kept turn",
        transcript:
          keptTurn +
          transcriptLine("user", "later-1", "Build done") +
          transcriptLine("assistant", "later-2", "Ok."),
      },
    ])("replaces the process when $name", ({ restoreFiles, delivered, transcript }) =>
      Effect.gen(function* () {
        const { h, turn } = yield* setup(transcript);
        if (delivered) {
          yield* h.startTurn("Two");
          yield* h.finishTurn();
        }
        const { providerThread } = yield* revert(
          h,
          turn,
          { ...h.lastProviderThread(), rollbackKeptBackgroundWork: true },
          restoreFiles,
        );
        assert.isUndefined(providerThread.rollbackKeptBackgroundWork);
        yield* h.startTurn("Next", { providerThread });
        assert.equal(h.claude.processCount(), 2);
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, reply);
      }).pipe(Effect.provide(layerAdapterTest)),
    );
  });

  it.effect("keeps the cache expiry of a background reply buffered between turns", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Run the check in the background.");
      yield* h.claude.emitAll([
        wakeTaskStarted,
        wakeNotification,
        F.assistantText("Started the check."),
        turnOneResult,
      ]);
      yield* h.awaitTerminal(1);
      yield* h.claude.emitAndWait(wakeTurnInit);
      const requestedAt = yield* DateTime.now;
      const messageId = "msg_background";
      yield* h.claude.emitAndWait(
        F.streamDelta({ type: "message_start", message: { id: messageId } }),
      );
      yield* TestClock.adjust("2 seconds");
      yield* h.claude.emitAndWait(
        F.assistantText(WAKE_ASSISTANT_TEXT, {
          messageId,
          usage: {
            input_tokens: 100,
            cache_creation: { ephemeral_5m_input_tokens: 50 },
          },
        }),
      );
      yield* h.awaitContinuation(1);
      yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
      yield* h.claude.emitAndWait(wakeResult);
      yield* h.awaitTerminal(2);
      const replyUsage = h.harness
        .eventsOf("provider_turn.updated")
        .findLast(({ providerTurn }) => providerTurn.ordinal === 2 && providerTurn.tokenUsage);
      assert.equal(
        replyUsage?.providerTurn.tokenUsage?.promptCacheExpiresAt,
        DateTime.formatIso(DateTime.add(requestedAt, { minutes: 5 })),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["local_bash", "local_agent"] as const)(
    "owes a wake turn when a %s task finishes during the last model request, not before the next tool round",
    (taskType) =>
      Effect.gen(function* () {
        const isCommand = taskType === "local_bash";
        const taskStarted = (taskId: string, toolUseId: string) =>
          F.taskStarted({
            taskId,
            toolUseId,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType,
          });
        const firstStarted = taskStarted(WAKE_TASK_ID, WAKE_TOOL_USE_ID);
        // Finishes during last model request -> wake owed
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run sleep in background, then reply.");
            yield* h.claude.emitAll([
              firstStarted,
              wakeNotification,
              F.assistantText("one\ntwo\nthree"),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.equal(yield* h.hasPendingBackgroundWork, isCommand);
            assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);
            // Moving to a compacted copy now would lose the report.
            assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
            assert.deepStrictEqual(
              h.publishedRoster().map((t) => t.taskId),
              isCommand ? [WAKE_TASK_ID] : [],
            );

            yield* h.claude.emitAndWait(wakeTurnInit);
            yield* h.claude.emitAndWait(wakeAssistant);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.claude.emitAndWait(wakeResult);
            yield* h.awaitTerminal(2);
            assert.isFalse(yield* h.hasPendingBackgroundWork);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
            assert.deepStrictEqual(h.publishedRoster(), []);
            assert.isFalse(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
          }),
        );

        // Claude does not mark a workflow as background work, but wakes up for it all the same
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const workflow = { taskId: "workflow-last-request", toolUseId: "toolu_workflow" };
            yield* h.startTurn("Run the workflow.");
            yield* h.claude.emitAll([
              F.taskStarted({ ...workflow, description: "Check", taskType: "local_workflow" }),
              F.taskNotification({ ...workflow, summary: WAKE_SUMMARY }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
          }),
        );

        // Finishes before next tool round -> folded into next model request, no wake owed
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run sleep in background, then read the file.");
            yield* h.claude.emitAll([
              firstStarted,
              wakeNotification,
              F.assistantToolUse({ id: "toolu_read_after_notice", name: "Read", input: {} }),
              F.toolResult({ toolUseId: "toolu_read_after_notice", content: "one" }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.isFalse(yield* h.hasPendingBackgroundWork);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
            assert.deepStrictEqual(h.publishedRoster(), []);
          }),
        );

        // Two finish together -> an empty result, then the wake that answers both
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = { taskId: "second-together", toolUseId: "toolu_second_together" };
            const endOnEmptyNotice = Effect.fnUntraced(function* (run: number) {
              yield* h.claude.emitAll([
                F.init(),
                F.result({
                  result: "",
                  numTurns: 0,
                  origin: { kind: "task-notification" },
                  terminalReason: null,
                }),
              ]);
              yield* h.awaitContinuation(run - 1);
              yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: run });
              yield* h.awaitTerminal(run);
            });
            const blocked = Effect.suspend(() =>
              h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
            );
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              wakeNotification,
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* endOnEmptyNotice(2);
            assert.isTrue(yield* blocked);
            yield* h.claude.emitAndWait(F.init());
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.claude.emitAll([wakeAssistant, wakeResult]);
            yield* h.awaitTerminal(3);
            assert.isFalse(yield* blocked);

            // Without that wake, the next message ends the wait for it.
            yield* h.claude.emitAndWait(wakeNotification);
            yield* endOnEmptyNotice(4);
            assert.isTrue(yield* blocked);
            yield* h.startTurn("Go on.", { providerTurnOrdinal: 5 });
            yield* h.claude.emitAndWait(F.init());
            yield* h.finishTurn();
            assert.isFalse(yield* blocked);
          }),
        );

        // Finishes while Claude reports another one, all before that wake's run starts
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = { taskId: "second-buffered", toolUseId: "toolu_second_buffered" };
            const blocked = Effect.suspend(() =>
              h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
            );
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* h.claude.emitAll([
              wakeNotification,
              wakeTurnInit,
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              wakeAssistant,
              wakeResult,
            ]);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.awaitTerminal(2);
            assert.isTrue(yield* blocked);
            yield* h.claude.emitAll([F.init(), F.assistantText("Second done."), wakeResult]);
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.awaitTerminal(3);
            assert.isFalse(yield* blocked);
          }),
        );

        // Finishes while Claude reports another one -> the wake owes a wake
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = {
              taskId: "second-last-request",
              toolUseId: "toolu_second_last_request",
            };
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* h.claude.emitAndWait(wakeNotification);
            yield* h.claude.emitAndWait(wakeTurnInit);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.claude.emitAll([
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              wakeAssistant,
              wakeResult,
            ]);
            yield* h.awaitTerminal(2);
            assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);

            yield* h.claude.emitAndWait(F.init());
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.claude.emitAll([F.assistantText("Second done."), wakeResult]);
            yield* h.awaitTerminal(3);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a compacted copy waiting until a resumed process has ended a turn", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const blocked = Effect.suspend(() =>
        h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
      );
      yield* h.startTurn("Say hi.");
      yield* h.finishTurn();
      yield* h.claude.endProcess(0);
      yield* Effect.yieldNow.pipe(
        Effect.andThen(blocked),
        Effect.repeat({ until: (ended) => ended }),
      );
      yield* h.startWakeTurn("Background task stopped.", {
        providerTurnOrdinal: 2,
        nativeThreadHasTurns: true,
      });
      yield* h.awaitTerminal(2);
      // That run ended without a prompt, so Claude has not yet read which work ended.
      assert.isTrue(yield* blocked);
      yield* h.startTurn("Go on.", { providerTurnOrdinal: 3 });
      yield* h.finishTurn();
      assert.isFalse(yield* blocked);
      // It starts no wake, so it stays buffered and must not hold the copy back.
      yield* h.claude.emitAndWait(
        F.rateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1_790_298_600 }),
      );
      assert.isFalse(yield* blocked);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { kept: "near the end of", wholeReads: 0 },
    { kept: "far from the end of", wholeReads: 2 },
  ])("rewinds to a turn $kept a long session with $wholeReads whole reads", ({ wholeReads }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const projectDir = path.join(environment.CLAUDE_CONFIG_DIR, "projects", "-workspace");
      const transcriptPath = path.join(projectDir, `${NATIVE_SESSION}.jsonl`);
      let streamed = 0;
      const h = yield* makeClaudeHarness({
        environment,
        fileSystem: {
          ...fileSystem,
          stream: (file, options) => {
            if (file === transcriptPath) streamed += 1;
            return fileSystem.stream(file, options);
          },
        },
      });
      const reply = "00000000-0000-4000-8000-000000068657";
      yield* h.startTurn("Plan the work.");
      yield* h.claude.emitAndWait(F.assistantText("Planned.", { uuid: reply }));
      yield* h.finishTurn("Planned.");
      const kept = h.lastProviderTurn();

      const note = path.join(projectDir, "memory", "note.md");
      yield* fileSystem.makeDirectory(path.dirname(note), { recursive: true });
      yield* fileSystem.writeFileString(note, "removed");
      const history = { type: "system", uuid: "history", parentUuid: null };
      const bulk = { type: "progress", data: "x".repeat(3 * 1024 * 1024) };
      const turn = { type: "assistant", uuid: reply, parentUuid: "history" };
      const next = { type: "user", uuid: "removed-prompt", parentUuid: reply };
      const write = {
        type: "user",
        uuid: "removed-note",
        parentUuid: "removed-prompt",
        toolUseResult: { type: "create", filePath: note, content: "removed", originalFile: null },
      };
      yield* fileSystem.writeFileString(
        transcriptPath,
        (wholeReads === 0 ? [history, bulk, turn, next, write] : [history, turn, next, bulk, write])
          .map((entry) => `${encodeJsonString(entry)}\n`)
          .join(""),
      );

      const { providerThread } = yield* h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-long-session"),
          appRunOrdinal: 1,
          providerTurn: kept,
        },
        providerThreadTurns: [kept],
      });
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, reply);
      assert.isFalse(yield* fileSystem.exists(note));
      assert.equal(streamed, wholeReads);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each<{ readonly links: boolean; readonly newerEmptyFile: boolean }>([
    { links: true, newerEmptyFile: false },
    { links: false, newerEmptyFile: false },
    { links: true, newerEmptyFile: true },
  ])(
    "forks a session from its original directory after the workspace root changes: %j",
    (scenario) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-root-" });
        const sourceCursor = "aaaaaaaa-0000-4000-8000-000000000002";
        const projectDir = NodePath.join(configDir, "projects", "-old-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const entry = (uuid: string, parentUuid: string | null, message: unknown) => ({
          type: parentUuid === null ? "user" : "assistant",
          uuid,
          parentUuid,
          sessionId: NATIVE_SESSION,
          cwd: "/old-workspace",
          isSidechain: false,
          timestamp: "2026-10-01T00:00:00.000Z",
          message,
        });
        yield* fileSystem.writeFileString(
          NodePath.join(projectDir, `${NATIVE_SESSION}.jsonl`),
          [
            entry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
            entry(sourceCursor, "aaaaaaaa-0000-4000-8000-000000000001", {
              role: "assistant",
              content: [{ type: "text", text: "inherited answer" }],
            }),
          ]
            .map((entry) => encodeJsonString(entry))
            .join("\n"),
        );
        if (scenario.newerEmptyFile) {
          const newProjectDir = NodePath.join(configDir, "projects", "-workspace");
          const emptyFile = NodePath.join(newProjectDir, `${NATIVE_SESSION}.jsonl`);
          yield* fileSystem.makeDirectory(newProjectDir);
          yield* fileSystem.writeFileString(emptyFile, "");
          const later = DateTime.toDate(DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"));
          yield* fileSystem.utimes(emptyFile, later, later);
        }
        const unsupported = (method: string) =>
          Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method }));
        const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
          Effect.provide(
            ClaudeAdapterV2.layerQueryRunner.pipe(
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(
                  ProviderEventLoggers.ProviderEventLoggers,
                  ProviderEventLoggers.NoOpProviderEventLoggers,
                ),
              ),
            ),
          ),
        );
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          ...(scenario.links
            ? {}
            : {
                fileSystem: {
                  ...fileSystem,
                  symlink: () => unsupported("symlink"),
                  link: () => unsupported("link"),
                },
              }),
          query: { onForkSession: realRunner.forkSession },
        });
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("provider-turn-claude-source");
        const targetThreadId = ThreadId.make("thread-claude-fork-target");
        const forked = yield* h.runtime.forkThread({
          sourceProviderThread: h.providerThread,
          sourceProviderTurns: [
            {
              id: providerTurnId,
              providerThreadId: h.providerThread.id,
              nodeId: NodeId.make("node-claude-source"),
              runAttemptId: RunAttemptId.make("run-attempt-claude-source"),
              nativeTurnRef: {
                driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
                nativeId: sourceCursor,
                strength: "weak",
              },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          ],
          providerTurnId,
          targetThreadId,
        });

        assert.equal(h.claude.forkCalls()[0]?.sessionId, NATIVE_SESSION);
        assert.deepEqual(h.claude.forkCalls()[0]?.options, { upToMessageId: sourceCursor });
        const forkedSessionId = forked.nativeThreadRef?.nativeId;
        assert.isString(forkedSessionId);
        assert.notEqual(forkedSessionId, NATIVE_SESSION);
        assert.include(
          yield* fileSystem.readFileString(NodePath.join(projectDir, `${forkedSessionId}.jsonl`)),
          "inherited answer",
        );
        assert.sameMembers(yield* fileSystem.readDirectory(projectDir), [
          `${NATIVE_SESSION}.jsonl`,
          `${forkedSessionId}.jsonl`,
        ]);
        assert.equal(forked.forkedFrom?.providerThreadId, h.providerThread.id);
        assert.equal(forked.forkedFrom?.providerTurnId, providerTurnId);

        yield* h.startTurn("Respond with fork ok", {
          providerThread: forked,
          appThread: {
            id: targetThreadId,
            lineage: {
              parentThreadId: h.threadId,
              relationshipToParent: "fork",
              rootThreadId: h.threadId,
            },
          },
        });
        assert.equal(h.claude.latestOptions()?.resume, forkedSessionId);
        assert.isUndefined(h.claude.latestOptions()?.sessionId);
        assert.equal(h.claude.latestOptions()?.cwd, "/workspace");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("leaves no transcript copy behind when a fork is stopped after writing it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-fork-" });
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(projectDir, `${NATIVE_SESSION}.jsonl`),
        `${encodeJsonString({
          type: "user",
          uuid: "aaaaaaaa-0000-4000-8000-000000000001",
          parentUuid: null,
          sessionId: NATIVE_SESSION,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-28T00:00:00.000Z",
          message: { role: "user", content: "hello" },
        })}\n`,
      );
      const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapterV2.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      let written = false;
      let stopWorker = true;
      const cleaning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        fileSystem: {
          ...fileSystem,
          remove: (path, options) =>
            !stopWorker && NodePath.basename(path).startsWith("t3-copy-")
              ? Deferred.succeed(cleaning, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(fileSystem.remove(path, options)),
                )
              : fileSystem.remove(path, options),
        },
        query: {
          // A worker stopped after writing the copy never reports its id.
          onForkSession: (input) =>
            realRunner.forkSession(input).pipe(
              Effect.tap(() => Effect.sync(() => (written = true))),
              Effect.filterOrElse(
                () => !stopWorker,
                () => Effect.interrupt,
              ),
            ),
        },
      });

      const fork = h.runtime.forkThread({
        sourceProviderThread: h.providerThread,
        targetThreadId: ThreadId.make("thread-claude-fork-stopped"),
      });
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(fork)));
      assert.isTrue(written);
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${NATIVE_SESSION}.jsonl`]);

      // The worker succeeded, but the caller cancels while the staging directory is closing.
      stopWorker = false;
      const pending = yield* fork.pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* Effect.raceFirst(Deferred.await(cleaning), Fiber.join(pending));
      assert.lengthOf(
        (yield* fileSystem.readDirectory(projectDir)).filter((name) => name.endsWith(".jsonl")),
        2,
      );
      pending.interruptUnsafe();
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${NATIVE_SESSION}.jsonl`]);

      const retried = yield* fork;
      assert.sameMembers(yield* fileSystem.readDirectory(projectDir), [
        `${NATIVE_SESSION}.jsonl`,
        `${retried.nativeThreadRef?.nativeId}.jsonl`,
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { awaited: true, compaction: false },
    { awaited: false, compaction: false },
    { awaited: true, compaction: true },
  ])(
    "a command that ends during the last request holds settlement until its wake (awaited: $awaited, during compaction: $compaction)",
    ({ awaited, compaction }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Start the check in the background, then stop.");
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_bash",
            runId: "run-command",
          }),
        );
        yield* h.claude.emitAndWait(
          F.bgTasksChanged([
            { task_id: WAKE_TASK_ID, task_type: "local_bash", description: WAKE_TASK_DESCRIPTION },
          ]),
        );
        if (awaited) {
          const answer = yield* h.runtime.awaitBackgroundTasks!({
            providerThread: h.providerThread,
            taskIds: [WAKE_TASK_ID],
            awaited: true,
          });
          assert.deepStrictEqual(answer.matched, [WAKE_TASK_ID]);
          yield* h.harness.awaitMatchingEvent(() =>
            h.publishedRoster().some((task) => task.awaited === true),
          );
          assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()), "held while it runs");
        }
        if (compaction) {
          yield* h.claude.emitAll([F.assistantText("Started it."), turnOneResult]);
          yield* h.awaitTerminal(1);
          assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()), "held while idle");
          yield* h.startTurn("/compact", { providerTurnOrdinal: 2 });
        }
        yield* h.claude.emitAll([
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            summary: WAKE_SUMMARY,
            runId: "run-command",
          }),
          F.bgTasksChanged([]),
          ...(compaction
            ? [F.result({ result: "", numTurns: 0 })]
            : [F.assistantText("Started it."), turnOneResult]),
        ]);
        yield* h.awaitTerminal(compaction ? 2 : 1);
        assert.isTrue(yield* h.hasPendingBackgroundWork);
        assert.deepStrictEqual(
          h.publishedRoster().map((task) => task.taskId),
          [WAKE_TASK_ID],
        );
        assert.isTrue(
          backgroundWorkHoldsCompletion(h.publishedRoster()),
          `owed wake published as ${JSON.stringify(h.publishedRoster())}`,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    "dropped",
    "confirmed withdrawn",
    "refused",
    "left unanswered",
    "refused, then started late",
    "withdrawn",
    "stopped",
  ] as const)("ends a wake run whose unread steer was %s and keeps its usage", (how) =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const h = yield* makeClaudeHarness(
        how === "confirmed withdrawn" || how.startsWith("refused") || how === "left unanswered"
          ? {
              query: {
                onWithdrawPrompt: (uuid) => {
                  asked.push(uuid);
                  return how === "left unanswered"
                    ? Effect.never
                    : Effect.succeed(how === "confirmed withdrawn");
                },
              },
            }
          : {},
      );
      yield* h.startTurn("Run the build in the background.");
      yield* h.claude.emitAll([
        wakeTaskStarted,
        F.result({ result: "Started.", userMessageUuid: h.claude.promptUuid(0) }),
      ]);
      yield* h.awaitTerminal(1);
      yield* h.claude.emitAndWait(wakeNotification);
      yield* h.claude.emitAndWait(wakeTurnInit);
      yield* h.awaitContinuation(1);
      const wake = yield* h.startWakeTurn("Background task completed.", {
        providerTurnOrdinal: 2,
      });
      const notes = ["a", "b"].map((key) => ({ key, text: `note ${key}` }));
      yield* h.steerTurn(wake, "And the tests?", { appContext: notes.slice(0, 1) });
      yield* h.claude.emitAndWait(wakeAssistant);
      yield* h.claude.emitAndWait(
        F.result({
          result: WAKE_ASSISTANT_TEXT,
          origin: { kind: "task-notification" },
          usage: { input_tokens: 40, output_tokens: 20 },
        }),
      );
      yield* TestClock.adjust("1 minute");
      yield* h.steerTurn(wake, "And the docs?", { appContext: notes });
      yield* TestClock.adjust("1 minute");
      // The later steer gets the full wait too.
      assert.lengthOf(h.harness.terminals(), 1);

      const steers = h.claude
        .offers()
        .slice(-2)
        .map(({ uuid }) => uuid!);
      if (how === "withdrawn") {
        for (const uuid of steers) {
          yield* h.claude.emitAndWait(F.commandLifecycle(uuid, "cancelled"));
        }
      } else if (how !== "stopped") {
        yield* TestClock.adjust("2 minutes");
        if (how === "left unanswered") yield* TestClock.adjust("30 seconds");
        if (how !== "dropped") yield* h.awaitTerminal(2);
        assert.deepEqual(asked, how === "dropped" ? [] : steers);
      } else {
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        });
      }
      assert.equal(
        (yield* h.awaitTerminal(2)).status,
        how === "stopped" ? "interrupted" : "completed",
      );
      assert.equal(h.lastProviderTurn().turnTokenUsage?.outputTokens, 20);
      // Only a pending steer is sent again. Claude may still run one it did not confirm dropping,
      // so that one is reported to the user.
      const sentAgain = how === "withdrawn" || how === "confirmed withdrawn";
      const last = h.harness.eventsOf("steer.updated").slice(-2);
      assert.deepEqual(
        last.map(({ status, unconfirmed }) => [status, unconfirmed]),
        sentAgain
          ? [
              ["pending", undefined],
              ["pending", undefined],
            ]
          : Array.from({ length: 2 }, () => ["cancelled", how === "stopped" ? undefined : true]),
      );
      if (how === "refused, then started late") {
        const offers = h.claude.offers().length;
        yield* h.claude.emitAll([
          F.commandLifecycle(steers[1]!, "started"),
          F.assistantText("The docs are done."),
          F.result({ result: "The docs are done.", userMessageUuid: steers[1]! }),
        ]);
        // The late answer still gets a run of its own.
        yield* h.awaitContinuation(2);
        assert.lengthOf(h.claude.offers(), offers);
      }
      if (how === "refused, then started late") return;
      // Claude may have dropped the notes with the steer, so the next prompt carries them again.
      yield* h.startTurn("And the tests?", { appContext: notes });
      const sent = encodeJsonString(h.claude.offers().at(-1)?.message.content);
      assert.include(sent, "note a");
      assert.include(sent, "note b");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("sends a withdrawn steer again when Claude starts a later steer meanwhile", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const steers: Array<string> = [];
      const h = yield* makeClaudeHarness({
        query: {
          onWithdrawPrompt: (uuid) =>
            uuid === steers[0]
              ? Effect.succeed(true)
              : Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Deferred.await(answer)),
                  Effect.as(false),
                ),
        },
      });
      const turn = yield* h.startTurn("Run the build.");
      for (const text of ["And the tests?", "And the docs?"]) {
        yield* h.steerTurn(turn, text);
        steers.push(h.claude.offers().at(-1)!.uuid!);
      }
      yield* h.claude.emitAndWait(
        F.result({ result: "Built.", userMessageUuid: h.claude.promptUuid(0) }),
      );
      yield* TestClock.adjust("2 minutes");
      yield* Deferred.await(asked);
      yield* h.claude.emitAndWait(F.commandLifecycle(steers[1]!, "started"));
      yield* Deferred.succeed(answer, undefined);
      yield* TestClock.adjust("1 second");
      yield* h.claude.emitAll([
        F.assistantText("The docs are done."),
        F.result({ result: "The docs are done.", userMessageUuid: steers[1]! }),
      ]);
      // No clock change: the run must not wait for the withdrawn steer.
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      assert.deepEqual(
        h.harness.eventsOf("steer.updated").map(({ status, unconfirmed }) => [status, unconfirmed]),
        [
          ["pending", undefined],
          ["pending", undefined],
          ["completed", undefined],
        ],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([false, true])(
    "ends the run for a stopped workflow at once, since Claude starts no turn for it (usage update: %s)",
    (usageUpdate) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const workflow = { taskId: "task-workflow", toolUseId: "toolu-workflow" };
        yield* h.startTurn("Run the workflow.");
        yield* h.claude.emitAll([
          F.assistantToolUse({ id: workflow.toolUseId, name: "Workflow", input: {} }),
          F.taskStarted({ ...workflow, taskType: "local_workflow", workflowName: "probe" }),
        ]);
        yield* h.finishTurn("Running.");
        yield* h.runtime.stopTask!({ providerThread: h.providerThread, taskId: workflow.taskId });
        yield* h.claude.emitAndWait(F.taskNotification({ ...workflow, status: "stopped" }));
        if (usageUpdate) yield* h.claude.emitAndWait(F.rateLimit({ status: "allowed" }));
        yield* h.awaitContinuation(1);
        yield* h.startWakeTurn("Workflow stopped.", { providerTurnOrdinal: 2 });
        // No clock moves here, so a run that waits for a wake would not have ended.
        assert.equal((yield* h.awaitTerminal(2)).status, "completed");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([{ status: "stopped" as const }, { ownedBySubagent: true }])(
    "a command whose end wakes no turn does not hold settlement: %j",
    (notice) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Start the server in the background, then stop.");
        yield* h.claude.emitAll([
          F.taskStarted({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_bash",
          }),
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            summary: WAKE_SUMMARY,
            ...notice,
          }),
          F.assistantText("Started it."),
          turnOneResult,
        ]);
        yield* h.awaitTerminal(1);
        assert.isFalse(backgroundWorkHoldsCompletion(h.publishedRoster()));
        // Claude never wakes for a notice that went to a subagent, so nothing may wait for it.
        if ("ownedBySubagent" in notice) assert.isEmpty(h.publishedRoster());
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});
