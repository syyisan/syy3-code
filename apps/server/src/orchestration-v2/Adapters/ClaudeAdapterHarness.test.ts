import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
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
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import type * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  ClaudeSdkFrames,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";
const WAKE_TASK_DESCRIPTION = "Background sleep test";
const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';
const WAKE_ASSISTANT_TEXT = "WAKE_DONE";

const F = ClaudeSdkFrames;

const turnOneResult = F.result({ result: "Kicked off the build in the background." });
const wakeAssistant = F.assistantText(WAKE_ASSISTANT_TEXT);
const wakeResult = F.result({ result: WAKE_ASSISTANT_TEXT, origin: { kind: "task-notification" } });

interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly routeModelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapterV2.ClaudeAdapterV2Options["onSessionInit"];
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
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
const makeClaudeHarness = Effect.fn("ClaudeAdapterV2.test.makeHarness")(function* (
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

const yieldTicks = (ticks: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let tick = 0; tick < ticks; tick++) yield* Effect.yieldNow;
  });

describe("ClaudeAdapterV2 with a scripted Claude", () => {
  const subagentStarted = (input: {
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly description?: string;
    readonly isBackgrounded?: boolean;
    readonly spawnDepth?: number;
    readonly prompt?: string;
    readonly runId?: string;
    readonly skipTranscript?: boolean;
    readonly ambient?: boolean;
  }) =>
    F.taskStarted({
      taskId: input.taskId,
      ...(input.toolUseId === undefined ? {} : { toolUseId: input.toolUseId }),
      description: input.description ?? "Audit recent commits",
      subagentType: "general-purpose",
      isBackgrounded: input.isBackgrounded ?? true,
      taskType: "local_agent",
      prompt: input.prompt ?? "Audit the last five commits.",
      ...(input.spawnDepth === undefined ? {} : { spawnDepth: input.spawnDepth }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.skipTranscript === undefined ? {} : { skipTranscript: input.skipTranscript }),
      ...(input.ambient === undefined ? {} : { ambient: input.ambient }),
    });

  const subagentAssistant = (input: {
    readonly parentToolUseId: string;
    readonly text?: string;
    readonly bashToolUseId?: string;
    readonly messageId?: string;
    readonly model?: string;
  }): ReadonlyArray<SDKMessage> => {
    const frames: Array<SDKMessage> = [];
    if (input.text !== undefined) {
      frames.push(
        F.assistantText(input.text, {
          parentToolUseId: input.parentToolUseId,
          ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          ...(input.model === undefined ? {} : { model: input.model }),
        }),
      );
    }
    if (input.bashToolUseId !== undefined) {
      frames.push(
        F.assistantToolUse(
          { id: input.bashToolUseId, name: "Bash", input: { command: "git log -5" } },
          { parentToolUseId: input.parentToolUseId },
        ),
      );
    }
    return frames;
  };

  it.effect.each(["no reply", "a reply"] as const)(
    "opens a run for the background work Claude reports as it resumes only with a reply (%s)",
    (wake) =>
      Effect.gen(function* () {
        // Claude sends these before the turn that opened it has attached.
        const h = yield* makeClaudeHarness({
          query: {
            onOpen: (_input, claude) =>
              claude.emitAll([
                F.taskNotification({ taskId: "task-lost-agent", status: "stopped" }),
                F.init(),
                F.rateLimit({ status: "allowed", rateLimitType: "five_hour" }),
                ...(wake === "a reply"
                  ? [wakeAssistant, wakeResult]
                  : [
                      F.result({
                        result: "",
                        numTurns: 0,
                        origin: { kind: "task-notification" },
                        terminalReason: null,
                      }),
                    ]),
              ]),
          },
        });
        yield* h.startTurn("The server restarted.", { nativeThreadHasTurns: true });
        yield* h.finishTurn("Resumed.");
        assert.lengthOf(h.continuationRequests, wake === "a reply" ? 1 : 0);
        assert.equal(yield* h.hasPendingBackgroundWork, wake === "a reply");
        if (wake === "no reply") return;
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
        assert.equal((yield* h.awaitTerminal(2)).status, "completed");
        assert.equal(
          h.harness.eventsOf("message.updated").at(-1)?.message.text,
          WAKE_ASSISTANT_TEXT,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { sent: "nothing more", opened: [F.init()] },
    {
      sent: "only a rate limit",
      opened: [F.init(), F.rateLimit({ status: "allowed", rateLimitType: "five_hour" })],
    },
  ])("ends a continuation whose process started no turn after its init ($sent)", ({ opened }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: { onOpen: (_input, claude) => claude.emitAll(opened) },
      });
      yield* h.startWakeTurn();
      yield* TestClock.adjust("119 seconds");
      yield* yieldTicks(50);
      assert.lengthOf(h.harness.terminals(), 0);
      yield* TestClock.adjust("1 second");
      yield* yieldTicks(50);
      assert.deepEqual(
        h.harness.terminals().map((terminal) => terminal.status),
        ["completed"],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a continuation open once its process shows a turn after its init", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: { onOpen: (_input, claude) => claude.emitAll([F.init()]) },
      });
      yield* h.startWakeTurn();
      yield* h.claude.emitAndWait(F.assistantText("Still working."));
      yield* TestClock.adjust("10 minutes");
      yield* yieldTicks(50);
      assert.lengthOf(h.harness.terminals(), 0);
      assert.equal((yield* h.finishTurn("Still working.")).status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("does not match a wait on a task that dies with its foreground subagent", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const shell = (task_id: string, parent_task_id?: string) => ({
        task_id,
        task_type: "local_bash",
        description: task_id,
        parent_task_id,
      });
      yield* h.startTurn("Run tests in subagents.");
      yield* h.claude.emitAll([
        F.taskStarted({
          taskId: "foreground-agent",
          toolUseId: "toolu_foreground_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: false,
        }),
        F.taskStarted({
          taskId: "background-agent",
          toolUseId: "toolu_background_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: true,
        }),
        F.bgTasksChanged([
          shell("root-shell"),
          shell("background-owned-shell", "background-agent"),
          shell("foreground-owned-shell", "foreground-agent"),
        ]),
      ]);
      yield* h.harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.pendingBackgroundTasks?.length === 3,
      );

      assert.deepStrictEqual(
        (yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds: ["root-shell", "background-owned-shell", "foreground-owned-shell"],
          awaited: true,
        })).matched,
        ["root-shell", "background-owned-shell"],
      );

      const waitOnForegroundOwned = h.runtime.awaitBackgroundTasks!({
        providerThread: h.providerThread,
        taskIds: ["foreground-owned-shell"],
        awaited: true,
      });
      const refused = { matched: [], unmatchedKind: "foreground_subagent" as const };
      assert.deepStrictEqual(yield* waitOnForegroundOwned, refused);

      // The mark stays, for a moved subagent that waits on the user after the main run ended.
      assert.deepStrictEqual(
        yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds: ["foreground-owned-shell"],
          awaited: true,
          needsUserAction: true,
        }),
        refused,
      );
      yield* h.harness.awaitEventOf("provider_thread.updated", (e) =>
        (e.providerThread.pendingBackgroundTasks ?? []).some(
          (task) => task.taskId === "foreground-owned-shell" && task.needsUserAction === true,
        ),
      );

      // A steer moves the subagent to the background, but its tasks still stop with it.
      yield* h.claude.emitAndWait(
        F.raw({
          type: "system",
          subtype: "task_updated",
          task_id: "foreground-agent",
          patch: { is_backgrounded: true },
        }),
      );
      assert.deepStrictEqual(yield* waitOnForegroundOwned, refused);

      // A resumed subagent runs in the background, so its tasks outlive its turn.
      yield* h.claude.emitAndWait(
        F.taskStarted({
          taskId: "foreground-agent",
          toolUseId: "toolu_resume_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: true,
        }),
      );
      assert.deepStrictEqual(yield* waitOnForegroundOwned, {
        matched: ["foreground-owned-shell"],
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("sends paths and block comments literally without disabling slash commands", () =>
    Effect.gen(function* () {
      // The default test model sends an "Ultrathink:" prefix, which hides the leading slash.
      const h = yield* makeClaudeHarness({
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, options: [] },
      });
      const turn = yield* h.startTurn("Find the trace files.");
      const path = "/private/var/tmp/traces";
      yield* h.steerTurn(turn, path);
      yield* h.steerTurn(turn, `/review ${path}`);
      const [, steer, command] = h.claude.offers();
      assert.equal(steer?.message.content, path);
      assert.equal(steer?.priority, "next");
      assert.isTrue(steer?.client_composed);
      assert.isUndefined(command?.client_composed);
      const comment = "/** How many items? */";
      yield* h.steerTurn(turn, comment);
      const commentSteer = h.claude.offers().at(-1);
      assert.equal(commentSteer?.message.content, comment);
      assert.equal(commentSteer?.priority, "next");
      assert.isTrue(commentSteer?.client_composed);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("opens no run for what a stopped agent still sent", () =>
    Effect.gen(function* () {
      const agent = { taskId: "task-stopped-agent", toolUseId: "toolu_stopped_agent" };
      const h = yield* makeClaudeHarness({
        query: {
          onOpen: (_input, claude, processIndex) =>
            processIndex === 0
              ? Effect.void
              : claude.emitAll([
                  F.taskNotification({ taskId: agent.taskId, status: "stopped" }),
                  F.init(),
                ]),
        },
      });
      yield* h.startTurn("Start an agent.");
      yield* h.claude.emitAndWait(
        F.taskStarted({ ...agent, taskType: "local_agent", isBackgrounded: true }),
      );
      yield* h.claude.emitAndWait(F.taskNotification({ ...agent, status: "stopped" }));
      yield* h.finishTurn();
      yield* h.claude.emitAndWait(
        F.toolResult(
          { toolUseId: "toolu_rejected", content: "Tool use rejected", isError: true },
          { parentToolUseId: agent.toolUseId },
        ),
      );
      yield* h.claude.endProcess(0);
      yield* yieldTicks(50);
      yield* h.startTurn("Go on.", { nativeThreadHasTurns: true });
      yield* h.finishTurn();
      assert.equal(h.claude.processCount(), 2);
      assert.lengthOf(h.continuationRequests, 0);
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("shows a background agent's work after its turn fails, then releases the process", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const TASK_ID = "agent-after-failure";
      const TOOL_USE_ID = "toolu-agent-after-failure";

      yield* h.startTurn("Start an agent.");
      yield* h.claude.emitAll([
        subagentStarted({ taskId: TASK_ID, toolUseId: TOOL_USE_ID }),
        F.result({ result: "API Error: 500", isError: true, terminalReason: "api_error" }),
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status === "failed") assert.isTrue(terminal.childTurnsContinue);

      yield* h.claude.emitAll(
        subagentAssistant({ parentToolUseId: TOOL_USE_ID, text: "Still working." }),
      );
      yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === "Still working.");

      // The agent finishes inside a user turn, which never drains the wake buffer.
      yield* h.startTurn("Continue.");
      yield* h.claude.emitAndWait(
        F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "Audit done." }),
      );
      yield* h.finishTurn();
      assert.equal(h.harness.eventsOf("subagent.updated").at(-1)?.subagent.status, "completed");
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    [{ error: "unknown", errorStatus: null }, "Claude API connection error."],
    [{ error: "server_error", errorStatus: 503 }, "Claude API server error (503)."],
    [{ error: "unknown", errorStatus: 418 }, "Claude API error (418)."],
    [{ error: "rate_limit", errorStatus: 429 }, "Claude API rate limit."],
  ] as const)("says what a retried request ran into (%j)", ([retry, message]) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Continue.");
      yield* h.claude.emitAndWait(F.apiRetry(retry));
      const event = yield* h.harness.awaitEventOf(
        "turn_item.updated",
        ({ turnItem }) => turnItem.type === "error",
      );
      if (event.turnItem.type !== "error") return;
      assert.equal(event.turnItem.failure.message, message);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: `63692` nested launches waited for the next wake and took the root's identity
  it.effect("shows a nested subagent launched while the root is idle as its owner's", () =>
    Effect.gen(function* () {
      const OUTER_TASK = "task-owned-outer";
      const OUTER_TOOL = "toolu-owned-outer";
      const NESTED_TASK = "task-owned-nested";
      const NESTED_TOOL = "toolu-owned-nested";
      const h = yield* makeClaudeHarness();
      const latest = (taskId: string) =>
        h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === taskId)?.subagent;

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: OUTER_TOOL,
          name: "Agent",
          input: { description: "Outer", prompt: "Audit", model: "claude-haiku-5-5" },
        }),
        subagentStarted({ taskId: OUTER_TASK, toolUseId: OUTER_TOOL }),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);

      yield* h.claude.emitAll([
        F.assistantToolUse(
          {
            id: NESTED_TOOL,
            name: "Agent",
            input: { description: "Nested check", prompt: "Reply with NESTED_OK" },
          },
          { parentToolUseId: OUTER_TOOL, model: "claude-haiku-5-5" },
        ),
        subagentStarted({
          taskId: NESTED_TASK,
          toolUseId: NESTED_TOOL,
          description: "Nested check",
          spawnDepth: 2,
          prompt: "Reply with NESTED_OK",
        }),
      ]);
      yield* h.claude.emit(
        F.taskProgress({ taskId: OUTER_TASK, description: "Waiting on the nested check" }),
      );
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.progress === "Waiting on the nested check",
      );
      const whileIdle = latest(NESTED_TASK)?.status;

      yield* h.startTurn("Any news?");
      yield* h.claude.emitAndWait(
        F.taskProgress({
          taskId: NESTED_TASK,
          toolUseId: NESTED_TOOL,
          description: "Running the check",
        }),
      );
      yield* h.claude.emitAndWait(
        F.taskNotification({ taskId: NESTED_TASK, toolUseId: NESTED_TOOL, summary: "NESTED_OK" }),
      );
      yield* h.finishTurn("Still waiting.");

      const outer = latest(OUTER_TASK);
      const nested = latest(NESTED_TASK);
      assert.deepEqual(
        {
          whileIdle,
          title: nested?.title,
          model: nested?.model,
          parentNodeId: nested?.parentNodeId,
          status: nested?.status,
        },
        {
          whileIdle: "running",
          title: "Nested check",
          model: "claude-haiku-5-5",
          parentNodeId: outer?.id,
          status: "completed",
        },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a nested subagent launched after a follow-up in its owner's run", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      const latest = (taskId: string) =>
        h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === taskId)?.subagent;

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: "toolu-run-outer",
          name: "Agent",
          input: { description: "Outer", prompt: "Audit" },
        }),
        subagentStarted({ taskId: "task-run-outer", toolUseId: "toolu-run-outer" }),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);
      yield* h.startTurn("Any news?");
      yield* h.finishTurn("Not yet.");

      yield* h.claude.emitAll([
        F.assistantToolUse(
          {
            id: "toolu-run-nested",
            name: "Agent",
            input: { description: "Nested check", prompt: "Check" },
          },
          { parentToolUseId: "toolu-run-outer" },
        ),
        subagentStarted({
          taskId: "task-run-nested",
          toolUseId: "toolu-run-nested",
          description: "Nested check",
          spawnDepth: 2,
        }),
      ]);
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.nativeTaskRef?.nativeId === "task-run-nested",
      );
      const permission = yield* h.claude
        .requestToolPermission({
          toolName: "Bash",
          toolInput: { command: "rm -f stale.log" },
          toolUseID: "nested-command",
          agentID: "task-run-nested",
        })
        .pipe(Effect.forkScoped);
      const request = yield* h.harness.awaitRequest();
      yield* h.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "accept" });
      assert.equal((yield* Fiber.join(permission))?.behavior, "allow");
      yield* h.claude.emit(
        F.taskNotification({ taskId: "task-run-nested", toolUseId: "toolu-run-nested" }),
      );
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) =>
          e.subagent.nativeTaskRef?.nativeId === "task-run-nested" &&
          e.subagent.status === "completed",
      );

      const outer = latest("task-run-outer");
      const nested = latest("task-run-nested");
      assert.equal(nested?.runId, outer?.runId);
      const created = h.harness
        .eventsOf("app_thread.created")
        .find((e) => e.appThread.id === nested?.childThreadId);
      assert.equal(created?.runId, outer?.runId);
      assert.lengthOf(h.continuationRequests, 0);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Cancelling an approval ends the turn while Claude keeps its agents working.
  it.effect.each(["owner's turn", "follow-up"] as const)(
    "a cancelled %s neither drops a nested subagent nor leaves it running",
    (cancelled) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const nested = () =>
          h.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.nativeTaskRef?.nativeId === "task-kept-nested")?.subagent;
        const cancelTurn = F.result({ result: "", terminalReason: "aborted_tools" });
        const launchNested = h.claude.emitAll([
          F.assistantToolUse(
            {
              id: "toolu-kept-nested",
              name: "Agent",
              input: { description: "Nested check", prompt: "Check" },
            },
            { parentToolUseId: "toolu-kept-outer" },
          ),
          subagentStarted({
            taskId: "task-kept-nested",
            toolUseId: "toolu-kept-nested",
            description: "Nested check",
            spawnDepth: 2,
          }),
        ]);

        const owner = yield* h.startTurn("Audit in the background.");
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: "toolu-kept-outer",
            name: "Agent",
            input: { description: "Outer", prompt: "Audit" },
          }),
          subagentStarted({ taskId: "task-kept-outer", toolUseId: "toolu-kept-outer" }),
          cancelled === "follow-up" ? F.result({ result: "Auditing." }) : cancelTurn,
        ]);
        yield* h.awaitTerminal(1);
        if (cancelled === "follow-up") yield* launchNested;
        yield* h.startTurn("Any news?");
        yield* h.claude.emit(
          cancelled === "follow-up" ? cancelTurn : F.result({ result: "Not yet." }),
        );
        yield* h.awaitTerminal(2);
        if (cancelled !== "follow-up") yield* launchNested;
        yield* h.claude.emitAndWait(
          F.taskNotification({ taskId: "task-kept-nested", toolUseId: "toolu-kept-nested" }),
        );
        if (cancelled === "follow-up") {
          const { subagent } = yield* h.harness.awaitEventOf(
            "subagent.updated",
            (e) =>
              e.subagent.nativeTaskRef?.nativeId === "task-kept-nested" &&
              e.subagent.status === "completed",
          );
          assert.equal(subagent.runId, owner.runId);
          return;
        }

        // T3 stopped reading the owner's run, so the next wake shows the agent.
        assert.isUndefined(nested());
        yield* h.claude.emitAll([
          F.taskNotification({ taskId: "task-kept-outer", toolUseId: "toolu-kept-outer" }),
          F.init(),
        ]);
        yield* h.awaitContinuation(1);
        const wake = yield* h.startWakeTurn();
        yield* h.finishTurn("Audited.");
        assert.deepInclude(nested(), { status: "completed", runId: wake.runId });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { reply: "a message", messages: [F.assistantText("First done.")] },
    { reply: "only its result", messages: [] },
  ])(
    "keeps a replayed wake running after an earlier wake that replied with $reply",
    ({ messages }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const commands = ["first", "second"].map((name) => ({
          taskId: `task-${name}`,
          toolUseId: `toolu_${name}`,
          runId: `run-${name}`,
        }));
        yield* h.startTurn("Run both commands in the background, then reply.");
        yield* h.claude.emitAll([
          ...commands.map((command) =>
            F.taskStarted({
              ...command,
              description: WAKE_TASK_DESCRIPTION,
              isBackgrounded: true,
              taskType: "local_bash",
            }),
          ),
          ...commands.map((command) => F.taskNotification({ ...command, summary: WAKE_SUMMARY })),
          turnOneResult,
        ]);
        yield* h.awaitTerminal(1);

        yield* h.claude.emitAndWait(F.init());
        yield* h.claude.emitAll(messages);
        yield* h.claude.emitAndWait(
          F.result({
            result: "First done.",
            origin: { kind: "task-notification", runId: "run-first" },
          }),
        );
        yield* h.claude.emitAndWait(F.init());
        yield* h.claude.emitAndWait(F.assistantText("Second is being handled."));
        yield* h.awaitContinuation(1);
        const wake = yield* h.startWakeTurn("Background task completed.", {
          providerTurnOrdinal: 2,
        });
        yield* h.claude.emitAndWait(F.assistantText("Second done."));
        yield* h.claude.emitAndWait(
          F.result({
            result: "Second done.",
            origin: { kind: "task-notification", runId: "run-second" },
          }),
        );
        yield* h.awaitTerminal(2);
        assert.deepEqual(
          {
            texts: h.harness
              .eventsOf("message.updated")
              .flatMap((e) => (e.message.runId === wake.runId ? [e.message.text] : [])),
            roster: h.publishedRoster().map((task) => task.taskId),
            pending: yield* h.hasPendingBackgroundWork,
          },
          {
            texts: ["First done.", "Second is being handled.", "Second done."],
            roster: [],
            pending: false,
          },
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("shows each reply of two replayed wakes that wrote no message", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const command = { taskId: "task-only", toolUseId: "toolu_only", runId: "run-only" };
      yield* h.startTurn("Run it in the background, then reply.");
      yield* h.claude.emitAll([
        F.taskStarted({
          ...command,
          description: WAKE_TASK_DESCRIPTION,
          isBackgrounded: true,
          taskType: "local_bash",
        }),
        turnOneResult,
      ]);
      yield* h.awaitTerminal(1);
      yield* h.claude.emitAll([
        F.taskNotification({ ...command, summary: WAKE_SUMMARY }),
        ...["First done.", "Second done."].flatMap((result) => [
          F.init(),
          F.result({ result, origin: { kind: "task-notification", runId: "run-only" } }),
        ]),
      ]);
      yield* h.awaitContinuation(1);
      yield* yieldTicks(50);
      const wake = yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
      yield* h.awaitTerminal(2);
      assert.deepEqual(
        h.harness
          .eventsOf("message.updated")
          .flatMap((e) => (e.message.runId === wake.runId ? [e.message.text] : [])),
        ["First done.", "Second done."],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("forks from a turn that replied before a worktree handoff detached its session", () =>
    Effect.gen(function* () {
      const uuid = "00000000-0000-4000-8000-0000000009aa";
      const h = yield* makeClaudeHarness();
      const side = yield* makeClaudeHarness({
        query: { onForkSession: () => Effect.succeed({ sessionId: "forked" }) },
      });
      yield* h.startTurn("Move to a worktree.");
      yield* h.claude.emitAndWait(F.assistantText("Moving.", { uuid }));
      // No terminal follows a detach, so RunExecutionService settles the last running snapshot.
      const { providerTurn: live } = yield* h.harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage !== undefined,
      );
      const settled = {
        ...live,
        status: "interrupted" as const,
        completedAt: live.startedAt,
      };
      yield* side.runtime.forkThread({
        sourceProviderThread: h.providerThread,
        sourceProviderTurns: [
          settled,
          {
            ...settled,
            id: ProviderTurnId.make("next"),
            ordinal: settled.ordinal + 1,
            status: "running",
            completedAt: null,
          },
        ],
        providerTurnId: settled.id,
        targetThreadId: ThreadId.make("side"),
      });
      assert.equal(side.claude.forkCalls()[0]?.options.upToMessageId, uuid);
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});
// END
