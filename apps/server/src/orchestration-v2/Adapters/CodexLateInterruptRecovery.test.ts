import {
  CodexSettings,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderTurn,
  ProviderSessionId,
  type ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import {
  codexRpcError,
  makeFakeCodexClient,
  type FakeCodexClientOptions,
} from "./CodexFakeClient.ts";

const layerAdapterTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const deriveCodexTurnId = (nativeTurnId: string) =>
  Effect.map(IdAllocator.IdAllocatorV2, (allocator) =>
    allocator.derive.providerTurn({
      driver: CodexAdapterV2.CODEX_DRIVER_KIND,
      nativeTurnId,
    }),
  );

const openCodexHarness = Effect.fn("CodexAdapterV2.test.openCodexHarness")(function* (options: {
  readonly scenario: string;
  readonly client: FakeCodexClientOptions;
}) {
  const fake = yield* makeFakeCodexClient(options.client);
  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CODEX_SETTINGS,
    environment: {},
    clientFactory: { open: () => Effect.succeed(fake.client) },
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(options.scenario).pipe(
      Effect.orDie,
    ),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }),
    },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-${options.scenario}`),
    providerSessionId: ProviderSessionId.make(`provider-session-${options.scenario}`),
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  });
  const thread = yield* harness.ensureThread({
    threadId: harness.defaultThreadId,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  });
  return {
    harness,
    thread,
    controller: fake.controller,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork ?? Effect.succeed(false),
  };
});

describe("CodexAdapterV2 late websocket interrupt recovery", () => {
  it.effect("waits for native start before interrupting an acknowledged queued turn", () =>
    Effect.gen(function* () {
      let interruptSent = false;
      let interruptReleased = false;
      const { harness, thread, controller, hasPendingBackgroundWork } = yield* openCodexHarness({
        scenario: "early-stop-await-native-start",
        client: {
          onRequest: (method, params, ctrl, fallback) => {
            if (method === "thread/goal/set") return Effect.never;
            if (method === "turn/start") {
              const threadId = (params as { readonly threadId: string }).threadId;
              return ctrl
                .schedule(
                  Effect.sleep("70 seconds").pipe(
                    Effect.andThen(ctrl.emitTurnStarted({ threadId, turnId: "early-stop-turn" })),
                  ),
                )
                .pipe(
                  Effect.as({
                    turn: {
                      id: "early-stop-turn",
                      items: [],
                      itemsView: "notLoaded",
                      status: "inProgress",
                      error: null,
                      startedAt: null,
                      completedAt: null,
                      durationMs: null,
                    },
                  }),
                );
            }
            if (method === "turn/interrupt") {
              interruptSent = true;
              const { threadId, turnId } = params as {
                readonly threadId: string;
                readonly turnId: string;
              };
              return ctrl
                .schedule(
                  Effect.delay(
                    ctrl.completeTurn({ threadId, turnId, status: "interrupted" }),
                    "15 seconds",
                  ),
                )
                .pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Effect.sync(() => {
                      interruptReleased = true;
                    }),
                  ),
                );
            }
            return fallback();
          },
        },
      });
      const turn = yield* thread.startTurn("Run a command.");
      const providerTurnId = yield* deriveCodexTurnId("early-stop-turn");
      yield* controller.emitGoalUpdated({
        threadId: thread.currentProviderThread().nativeThreadRef!.nativeId!,
        status: "active",
      });
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.goal?.status === "active",
      );
      const interrupt = yield* turn
        .interrupt({ providerTurnId })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("10 seconds");
      assert.isEmpty(harness.terminals());
      assert.isFalse(interruptSent, "Stop must not reach Codex before native turn/started");
      assert.equal((yield* Fiber.join(interrupt))._tag, "ProviderAdapterInterruptTimeoutError");
      assert.isTrue(controller.requests().some((r) => r.method === "thread/goal/set"));
      yield* TestClock.adjust(59_999);
      assert.isFalse(interruptSent);
      yield* TestClock.adjust(1);
      assert.isTrue(interruptSent);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(interruptReleased);
      assert.isEmpty(harness.terminals());
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const capacityError = {
    message: "Selected model is at capacity. Please try a different model.",
    codexErrorInfo: "serverOverloaded",
  };
  const lateInterruptError = {
    message:
      '{"type":"error","status":400,"error":{"message":"no active upstream websocket for response.interrupt","type":"invalid_request_error"}}',
    codexErrorInfo: "other",
  };

  it.effect.each([
    { mode: "recover", maxRetries: 1, outcome: "completed" },
    { mode: "exhaust", maxRetries: 5, outcome: "failed" },
    { mode: "late-interrupt", maxRetries: 1, outcome: "completed" },
    { mode: "unrecorded-prompt", maxRetries: 0, outcome: "failed" },
    { mode: "no-progress", maxRetries: 1, outcome: "failed" },
    { mode: "new-progress", maxRetries: 2, outcome: "completed" },
    { mode: "reasoning-only", maxRetries: 2, outcome: "completed" },
    { mode: "stop-preparing", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-starting", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-rejected", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-unloaded", maxRetries: 2, outcome: "interrupted" },
    { mode: "capacity-then-late", maxRetries: 2, outcome: "completed" },
    { mode: "goal-progress", maxRetries: 2, outcome: "completed" },
    { mode: "first-in-goal", maxRetries: 2, outcome: "completed" },
    { mode: "progress-before-goal", maxRetries: 2, outcome: "completed" },
    { mode: "progress-at-limit", maxRetries: 2, outcome: "failed" },
  ] as const)(
    "retries capacity and late-interrupt failures ($mode)",
    ({ mode, maxRetries, outcome }) =>
      Effect.gen(function* () {
        let attempts = 0;
        const err = mode === "recover" || mode === "exhaust" ? capacityError : lateInterruptError;
        const progress =
          err === lateInterruptError && maxRetries === 2 && mode !== "capacity-then-late";
        const preparing = yield* Deferred.make<void>();
        const { harness, thread, controller } = yield* openCodexHarness({
          scenario: `retry-${mode}`,
          client: {
            onRequest: (method, params, ctrl, fallback) => {
              if (mode === "stop-starting" && method === "turn/interrupt") {
                const { threadId, turnId } = params as {
                  readonly threadId: string;
                  readonly turnId: string;
                };
                if (threadId !== "retry-child") {
                  return ctrl
                    .schedule(
                      Effect.delay(
                        ctrl.completeTurn({ threadId, turnId, status: "interrupted" }),
                        "1 second",
                      ),
                    )
                    .pipe(
                      Effect.andThen(Effect.fail(codexRpcError(method, -32_000, "Stop failed"))),
                    );
                }
              }
              if (mode === "stop-unloaded" && attempts === 2 && method === "turn/start") {
                attempts++;
                return Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never));
              }
              if (mode === "stop-rejected" && attempts === 2 && method === "turn/start") {
                return Deferred.succeed(preparing, undefined).pipe(
                  Effect.andThen(Effect.sleep("1 second")),
                  Effect.andThen(Effect.fail(codexRpcError(method, -32603, "Start failed"))),
                );
              }
              if (
                attempts === 2 &&
                ((mode === "stop-preparing" && method === "config/read") ||
                  (mode === "stop-starting" && method === "turn/start"))
              ) {
                return Deferred.succeed(preparing, undefined).pipe(
                  Effect.andThen(Effect.delay(fallback(), "70 seconds")),
                );
              }
              return fallback();
            },
            onTurnInterrupt: ({ threadId, turnId, controller }) =>
              controller.completeTurn({ threadId, turnId, status: "interrupted" }),
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                const index = attempts++;
                if (mode === "stop-starting" && index === 2) return;
                if (mode === "unrecorded-prompt") {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                } else if (err === lateInterruptError && index === 0) {
                  yield* controller.emitItem({
                    phase: "completed",
                    threadId,
                    turnId,
                    item: {
                      type: "userMessage",
                      id: turnId,
                      content: [{ type: "text", text: "Continue.", text_elements: [] }],
                    },
                  });
                }
                const beforeGoal = mode === "progress-before-goal" && index === 1;
                if (mode === "stop-starting" && index === 1) {
                  yield* controller.emitSubagentStarted({
                    parentThreadId: threadId,
                    parentTurnId: turnId,
                    childThreadId: "retry-child",
                    childTurnId: "retry-child-turn",
                  });
                  yield* controller.emitCommand({
                    threadId: "retry-child",
                    turnId: "retry-child-turn",
                    id: "retry-child-cmd",
                    command: "sleep 30",
                    processId: "57682",
                    status: "inProgress",
                  });
                }
                if (mode === "no-progress" && index === 1) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "" });
                  yield* controller.emitNotification("item/plan/delta", {
                    threadId,
                    turnId,
                    itemId: "empty-plan",
                    delta: "",
                  });
                }
                if (beforeGoal || (mode === "no-progress" && index === 0)) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                }
                if (
                  beforeGoal ||
                  (mode === "goal-progress" && index === 1) ||
                  (mode === "first-in-goal" && index === 0)
                ) {
                  yield* controller.emitGoalUpdated({ threadId, turnId, status: "active" });
                  yield* controller.completeTurn({ threadId, turnId, status: "completed" });
                  turnId = "goal-follow-up";
                  yield* controller.emitTurnStarted({ threadId, turnId });
                  yield* controller.emitGoalUpdated({ threadId, turnId, status: "complete" });
                }
                if (mode === "first-in-goal" && index === 0) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                }
                if (index === 1 && (mode === "reasoning-only" || mode === "no-progress")) {
                  yield* controller.emitItem({
                    phase: "completed",
                    threadId,
                    turnId,
                    item: {
                      type: "reasoning",
                      id: "completion-only",
                      summary: [mode === "reasoning-only" ? "Progress" : ""],
                      content: [],
                    },
                  });
                } else if (progress && index > 0 && !beforeGoal) {
                  for (const status of ["inProgress", "completed"] as const) {
                    yield* controller.emitCommand({
                      threadId,
                      turnId,
                      id: `cmd-${index}`,
                      command: `echo ${index}`,
                      status,
                    });
                  }
                }
                if (index < maxRetries || outcome === "failed") {
                  const error = mode === "capacity-then-late" && index === 0 ? capacityError : err;
                  yield* controller.emitError({
                    threadId,
                    turnId,
                    willRetry: false,
                    message: error.message,
                    codexErrorInfo: error.codexErrorInfo,
                  });
                  yield* controller.completeTurn({
                    threadId,
                    turnId,
                    status: "failed",
                    error,
                  });
                  return;
                }
                yield* controller.completeTurn({ threadId, turnId, status: "completed" });
              }),
          },
        });
        const turn = yield* thread.startTurn("Continue.");
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          yield* harness
            .awaitEventOf(
              "turn_item.updated",
              (event) =>
                event.turnItem.type === "error" &&
                event.turnItem.status === "running" &&
                (mode === "capacity-then-late" && attempt === 2
                  ? event.turnItem.retry?.maxAttempts === 2
                  : event.turnItem.retry?.attempt === attempt),
            )
            .pipe(Effect.raceFirst(turn.awaitTerminal()));
          assert.isEmpty(harness.terminals());
          yield* TestClock.adjust(
            mode === "capacity-then-late" ? 2_000 : Math.min(2_000 * 2 ** (attempt - 1), 30_000),
          );
        }
        if (mode === "no-progress") yield* TestClock.adjust("4 seconds");
        if (outcome === "interrupted") {
          yield* Deferred.await(preparing);
          const stop = yield* turn.interrupt().pipe(Effect.result, Effect.forkScoped);
          yield* TestClock.adjust("10 seconds");
          if (mode === "stop-unloaded") {
            yield* harness.session.unloadThread!({
              providerThread: thread.currentProviderThread(),
            });
            yield* thread.resume();
            const next = yield* thread.startTurn("Next.");
            assert.equal((yield* next.awaitTerminal()).status, "completed");
            assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
            return;
          }
          if (mode === "stop-starting") {
            assert.deepEqual(
              controller
                .requests()
                .filter((r) => r.method === "turn/interrupt")
                .map((r) => r.params),
              [{ threadId: "retry-child", turnId: "retry-child-turn" }],
            );
            assert.isTrue(
              controller
                .requests()
                .some((r) => r.method === "thread/backgroundTerminals/terminate"),
            );
          }
          yield* TestClock.adjust("60 seconds");
          const result = yield* Fiber.join(stop);
          if (mode === "stop-starting") {
            assert.equal(
              result._tag === "Failure" && result.failure._tag,
              "ProviderAdapterInterruptTimeoutError",
            );
            assert.lengthOf(
              controller.requests().filter((r) => r.method === "turn/interrupt"),
              2,
            );
            assert.isEmpty(harness.terminals());
            yield* TestClock.adjust("1 second");
          } else {
            assert.equal(result._tag, "Success");
          }
        }
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, outcome);
        assert.lengthOf(harness.terminals(), 1);
        const starts = controller.requests().filter((r) => r.method === "turn/start");
        assert.lengthOf(starts, mode === "stop-preparing" ? 2 : 1 + maxRetries);
        for (const start of starts.slice(1)) {
          assert.deepEqual((start.params as { readonly input: unknown }).input, []);
        }
        const retryItems = harness.turnItems().filter((item) => item.type === "error");
        if (progress) {
          assert.deepEqual(
            retryItems.map((item) => [item.retry?.attempt, item.retry?.maxAttempts, item.status]),
            [
              [1, 2, "completed"],
              [2, 2, outcome === "interrupted" ? "interrupted" : "completed"],
            ],
          );
          assert.lengthOf(
            harness
              .turnItems()
              .filter((item) => item.type === "command_execution" && item.status === "completed"),
            mode === "progress-before-goal" ||
              mode === "reasoning-only" ||
              outcome === "interrupted"
              ? 1
              : 2,
          );
        } else {
          assert.lengthOf(retryItems, maxRetries === 0 ? 0 : 1);
        }
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const userMessage = (threadId: string, turnId: string) => ({
    phase: "completed" as const,
    threadId,
    turnId,
    item: {
      type: "userMessage" as const,
      id: `user-${turnId}`,
      content: [{ type: "text" as const, text: "Continue.", text_elements: [] }],
    },
  });

  it.effect.each(["stream-reconnect", "capacity-continuation"] as const)(
    "keeps a run whose hidden reasoning is silent past the retry deadline ($0)",
    (mode) =>
      Effect.gen(function* () {
        let starts = 0;
        const { harness, thread, controller } = yield* openCodexHarness({
          scenario: `silent-reasoning-${mode}`,
          client: {
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                if (starts++ === 0) {
                  yield* controller.emitItem(userMessage(threadId, turnId));
                  if (mode === "capacity-continuation") {
                    yield* controller.emitError({
                      threadId,
                      turnId,
                      willRetry: false,
                      ...capacityError,
                    });
                    return yield* controller.completeTurn({
                      threadId,
                      turnId,
                      status: "failed",
                      error: capacityError,
                    });
                  }
                  yield* controller.emitError({
                    threadId,
                    turnId,
                    willRetry: true,
                    message: "Reconnecting... 1/5",
                    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
                  });
                  yield* Effect.sleep("2 seconds");
                }
                yield* controller.emitItem({
                  phase: "started",
                  threadId,
                  turnId,
                  item: { type: "reasoning", id: "hidden", summary: [], content: [] },
                });
                yield* Effect.sleep("11 minutes");
                yield* controller.emitTextTurn({ threadId, turnId, text: "Answer" });
              }),
            onTurnInterrupt: ({ threadId, turnId, controller }) =>
              controller.completeTurn({ threadId, turnId, status: "interrupted" }),
          },
        });
        const turn = yield* thread.startTurn("Continue.");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "running",
        );
        yield* TestClock.adjust("2 seconds");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "completed",
        );
        yield* TestClock.adjust("12 minutes");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.isFalse(controller.requests().some((r) => r.method === "turn/interrupt"));
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["already-started", "still-queued"] as const)(
    "ends or reports a Stop that Codex rejects on a queued turn ($0)",
    (mode) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openCodexHarness({
          scenario: `rejected-stop-${mode}`,
          client: {
            onRequest: (method, params, ctrl, fallback) => {
              if (method === "turn/interrupt")
                return Effect.fail(codexRpcError(method, -32_000, "Stop failed"));
              if (method !== "turn/start") return fallback();
              const { threadId } = params as { readonly threadId: string };
              const started = ctrl.emitTurnStarted({ threadId, turnId: "queued-turn" });
              return ctrl
                .schedule(mode === "still-queued" ? Effect.delay(started, "5 seconds") : started)
                .pipe(
                  Effect.as({
                    turn: {
                      id: "queued-turn",
                      items: [],
                      itemsView: "notLoaded",
                      status: "inProgress",
                      error: null,
                      startedAt: null,
                      completedAt: null,
                      durationMs: null,
                    },
                  }),
                );
            },
          },
        });
        const turn = yield* thread.startTurn("Continue.");
        yield* turn.awaitStarted();
        yield* TestClock.adjust("1 second");
        const stop = yield* turn.interrupt().pipe(Effect.flip, Effect.forkScoped);
        yield* TestClock.adjust("6 seconds");
        const failure = yield* Fiber.join(stop);
        if (mode === "still-queued") {
          assert.equal(failure._tag, "ProviderAdapterInterruptTimeoutError");
          assert.isEmpty(harness.terminals());
          // Force stop unloads the thread.
          yield* harness.session.unloadThread!({
            providerThread: thread.currentProviderThread(),
          });
        } else {
          assert.equal(failure._tag, "ProviderAdapterInterruptError");
        }
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["delay", "preparing"] as const)(
    "archiving during a retry's $0 does not start it again",
    (phase) =>
      Effect.gen(function* () {
        let starts = 0;
        const preparing = yield* Deferred.make<void>();
        const { harness, thread, controller } = yield* openCodexHarness({
          scenario: `archive-retry-${phase}`,
          client: {
            onRequest: (method, _params, _ctrl, fallback) =>
              method === "config/read" && starts === 1
                ? Deferred.succeed(preparing, undefined).pipe(
                    Effect.andThen(Effect.delay(fallback(), "20 seconds")),
                  )
                : fallback(),
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                if (starts++ > 0)
                  return yield* controller.emitTextTurn({ threadId, turnId, text: "Again" });
                yield* controller.emitItem(userMessage(threadId, turnId));
                yield* controller.emitError({
                  threadId,
                  turnId,
                  willRetry: false,
                  ...lateInterruptError,
                });
                yield* controller.completeTurn({
                  threadId,
                  turnId,
                  status: "failed",
                  error: lateInterruptError,
                });
              }),
          },
        });
        const turn = yield* thread.startTurn("Continue.");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "running",
        );
        if (phase === "preparing") {
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(preparing);
        }
        yield* harness.session.unloadThread!({
          providerThread: thread.currentProviderThread(),
          archive: true,
        });
        yield* TestClock.adjust("30 seconds");
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        assert.lengthOf(
          controller.requests().filter((r) => r.method === "turn/start"),
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const childThreadId = "native-subagent-thread";

  it.effect.each([
    "start rejected",
    "stopped while preparing",
    "stopped between goal turns",
  ] as const)(
    "returns an accepted, unread steer once when the run ends outside its native turn: %s",
    (ending) =>
      Effect.gen(function* () {
        let starts = 0;
        const preparing = yield* Deferred.make<void>();
        const { harness, thread, controller } = yield* openCodexHarness({
          scenario: `unread-steer-${ending.replaceAll(" ", "-")}`,
          client: {
            onRequest: (method, _params, _controller, fallback) => {
              if (method === "thread/goal/set")
                return Effect.fail(codexRpcError(method, -32603, "Pause failed"));
              if (starts === 1 && ending === "start rejected" && method === "turn/start")
                return Effect.fail(codexRpcError(method, -32603, "Start failed"));
              if (starts === 1 && ending === "stopped while preparing" && method === "config/read")
                return Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never));
              return fallback();
            },
            onTurnStart: () =>
              Effect.sync(() => {
                starts++;
              }),
          },
        });
        const turn = yield* thread.startTurn("Work.");
        yield* turn.awaitStarted();
        yield* turn.steer("Also this.");
        const threadId = thread.currentProviderThread().nativeThreadRef!.nativeId!;
        const turnId = harness.providerTurns().find((item) => item.status === "running")!
          .nativeTurnRef!.nativeId!;
        if (ending === "stopped between goal turns") {
          yield* controller.emitGoalUpdated({ threadId, turnId, status: "active" });
          yield* controller.completeTurn({ threadId, turnId });
        } else {
          yield* controller.completeTurn({
            threadId,
            turnId,
            status: "failed",
            error: { message: "At capacity.", codexErrorInfo: "serverOverloaded" },
          });
          yield* TestClock.adjust("2 seconds");
        }
        if (ending === "stopped while preparing") yield* Deferred.await(preparing);
        if (ending !== "start rejected") yield* turn.interrupt();
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, ending === "start rejected" ? "failed" : "interrupted");
        assert.deepEqual(
          harness
            .events()
            .flatMap((event) =>
              event.type === "steer.updated"
                ? [event.status]
                : event.type === "turn.terminal"
                  ? ["run ended"]
                  : [],
            ),
          ["pending", "run ended"],
        );
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["idle", "working on a later turn"] as const)(
    "Stop ends native subagents that outlived their parent turn while the root is %s",
    (root) =>
      Effect.gen(function* () {
        let rootTurns = 0;
        const { harness, thread, controller, continuationRequests, hasPendingBackgroundWork } =
          yield* openCodexHarness({
            scenario: `codex-stop-settled-parent-${root.replaceAll(" ", "-")}`,
            client: {
              onTurnStart: ({ threadId, turnId, controller }) =>
                Effect.gen(function* () {
                  rootTurns += 1;
                  if (rootTurns > 1) return;
                  yield* controller.emitSubagentStarted({
                    parentThreadId: threadId,
                    parentTurnId: turnId,
                    childThreadId,
                    childTurnId: "worker-turn",
                  });
                  yield* controller.emitCommand({
                    threadId: childThreadId,
                    turnId: "worker-turn",
                    id: "worker-command",
                    command: "sleep 300",
                    processId: "4242",
                    status: "inProgress",
                  });
                  yield* controller.emitSubagentStarted({
                    parentThreadId: threadId,
                    parentTurnId: turnId,
                    childThreadId: "native-lead-thread",
                    childTurnId: "lead-turn",
                    agentPath: "/root/lead",
                  });
                  yield* controller.emitSubagentStarted({
                    parentThreadId: "native-lead-thread",
                    parentTurnId: "lead-turn",
                    childThreadId: "native-nested-thread",
                    childTurnId: "nested-turn",
                    agentPath: "/root/lead/nested",
                  });
                  yield* controller.completeTurn({
                    threadId: "native-lead-thread",
                    turnId: "lead-turn",
                  });
                  yield* controller.completeTurn({ threadId, turnId });
                }),
              onTurnInterrupt: ({ threadId, turnId, controller }) =>
                controller.completeTurn({
                  threadId,
                  turnId,
                  // A child that fails while being stopped must not wake the parent either.
                  status: turnId === "worker-turn" ? "failed" : "interrupted",
                }),
            },
          });
        const { terminal } = yield* thread.turn("Spawn.");
        assert.isTrue(yield* hasPendingBackgroundWork);
        let providerTurnId = terminal.providerTurnId;
        if (root !== "idle") {
          const later = yield* thread.startTurn("Keep going.");
          yield* later.awaitStarted();
          providerTurnId = yield* deriveCodexTurnId("fake-codex-turn-2");
        }

        yield* harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId,
          requestRuntimeRestart: true,
        });

        const requested = (method: string, key: string) =>
          controller
            .requests()
            .filter((request) => request.method === method)
            .map((request) => (request.params as Record<string, unknown>)[key]);
        assert.sameMembers(requested("turn/interrupt", "turnId"), [
          "worker-turn",
          "nested-turn",
          ...(root === "idle" ? [] : ["fake-codex-turn-2"]),
        ]);
        assert.deepEqual(requested("thread/backgroundTerminals/terminate", "processId"), ["4242"]);
        assert.isFalse(yield* hasPendingBackgroundWork);
        assert.isEmpty(continuationRequests);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps an outliving subagent open until Codex confirms Stop", () =>
    Effect.gen(function* () {
      const { harness, thread, controller, continuationRequests, hasPendingBackgroundWork } =
        yield* openCodexHarness({
          scenario: "codex-stop-settled-parent-unconfirmed",
          client: {
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                yield* controller.emitSubagentStarted({
                  parentThreadId: threadId,
                  parentTurnId: turnId,
                  childThreadId,
                  childTurnId: "worker-turn",
                });
                yield* controller.completeTurn({ threadId, turnId });
              }),
          },
        });
      const { terminal } = yield* thread.turn("Spawn.");
      const stopping = yield* harness.session
        .interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* TestClock.adjust("10 seconds");
      const stopped = yield* Fiber.join(stopping);
      assert.equal(
        stopped._tag === "Failure" ? stopped.failure._tag : "confirmed",
        "ProviderAdapterInterruptTimeoutError",
      );
      assert.equal(harness.subagents().at(-1)?.status, "running");

      yield* controller.completeTurn({ threadId: childThreadId, turnId: "worker-turn" });
      yield* harness.awaitEventOf(
        "subagent.updated",
        (event) => event.subagent.status === "interrupted",
      );
      assert.isFalse(yield* hasPendingBackgroundWork);
      assert.isEmpty(continuationRequests);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});

const makeSourceTurn = (input: {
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
      : { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: input.nativeId, strength: "strong" },
  ordinal: input.ordinal,
  status: "completed",
  startedAt: input.now,
  completedAt: input.now,
});

describe("CodexAdapterV2 archived threads", () => {
  // regression: upstream issue `56610`, every parent idle pass re-archived finished delegated children
  it.effect("archives a finished thread once across repeated archive unloads", () =>
    Effect.gen(function* () {
      const archived = new Set<string>();
      const { harness, thread, controller } = yield* openCodexHarness({
        scenario: "codex-archive-once",
        client: {
          onRequest: (method, params, _ctrl, fallback) => {
            if (method === "thread/archive") {
              const threadId = (params as { readonly threadId: string }).threadId;
              if (archived.has(threadId)) {
                return Effect.fail(
                  codexRpcError(method, -32600, `no rollout found for thread id ${threadId}`),
                );
              }
              archived.add(threadId);
              return Effect.succeed({});
            }
            return fallback();
          },
        },
      });
      yield* thread.turn("Finish.");
      const unload = harness.session.unloadThread!({
        providerThread: thread.currentProviderThread(),
        archive: true,
      });
      yield* unload;
      yield* unload;
      yield* unload;
      assert.equal(controller.requests().filter((r) => r.method === "thread/archive").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: upstream issue `56610`, a rollout archived before this session opened is refused once, not per pass
  it.effect("stops archiving a thread whose rollout Codex no longer finds", () =>
    Effect.gen(function* () {
      const { harness, thread, controller } = yield* openCodexHarness({
        scenario: "codex-archive-rollout-gone",
        client: {
          onRequest: (method, params, _ctrl, fallback) =>
            method === "thread/archive"
              ? Effect.fail(
                  codexRpcError(
                    method,
                    -32600,
                    `no rollout found for thread id ${(params as { readonly threadId: string }).threadId}`,
                  ),
                )
              : fallback(),
        },
      });
      yield* thread.turn("Finish.");
      const providerThread = thread.currentProviderThread();
      const archive = harness.session.unloadThread!({ providerThread, archive: true });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(archive)));
      assert.isTrue(harness.session.isThreadArchived!(providerThread));
      yield* archive;
      assert.equal(controller.requests().filter((r) => r.method === "thread/archive").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: upstream issue `56610`, a fork that unarchives its source must not leave it recorded as archived
  it.effect("archives a thread again after a fork unarchived it", () =>
    Effect.gen(function* () {
      const archived = new Set<string>();
      const { harness, thread, controller } = yield* openCodexHarness({
        scenario: "codex-rearchive-after-fork",
        client: {
          onRequest: (method, params, _ctrl, fallback) => {
            const threadId = (params as { readonly threadId?: string })?.threadId ?? "";
            if (method === "thread/archive") {
              if (archived.has(threadId)) {
                return Effect.fail(
                  codexRpcError(method, -32600, `no rollout found for thread id ${threadId}`),
                );
              }
              archived.add(threadId);
              return Effect.succeed({});
            }
            if (method === "thread/unarchive") archived.delete(threadId);
            if (method === "thread/fork" && archived.has(threadId)) {
              return Effect.fail(codexRpcError(method, -32600, `session ${threadId} is archived`));
            }
            if (method === "thread/turns/list") {
              return Effect.succeed({
                data: [{ id: "native-turn-first", items: [], status: "completed", error: null }],
                nextCursor: null,
              });
            }
            return fallback();
          },
        },
      });
      yield* thread.turn("Finish.");
      const providerThread = thread.currentProviderThread();
      const archive = harness.session.unloadThread!({ providerThread, archive: true });
      const archiveRequests = () =>
        controller.requests().filter((r) => r.method === "thread/archive").length;
      yield* archive;
      assert.isTrue(harness.session.isThreadArchived!(providerThread));

      const firstTurn = makeSourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: providerThread.id,
        now: yield* DateTime.now,
      });
      yield* thread.fork({
        sourceProviderTurns: [firstTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-rearchive-fork-target"),
      });
      assert.isFalse(harness.session.isThreadArchived!(providerThread));
      yield* archive;
      yield* archive;
      assert.equal(archiveRequests(), 2);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("archives again after an unarchived thread fails to resume", () =>
    Effect.gen(function* () {
      let resumes = 0;
      const { harness, thread, controller } = yield* openCodexHarness({
        scenario: "codex-rearchive-after-failed-resume",
        client: {
          onRequest: (method, params, _ctrl, fallback) => {
            if (method !== "thread/resume") return fallback();
            const { threadId } = params as { readonly threadId: string };
            return Effect.fail(
              codexRpcError(
                method,
                -32600,
                resumes++ === 0 ? `session ${threadId} is archived` : "failed to load rollout",
              ),
            );
          },
        },
      });
      const archive = harness.session.unloadThread!({
        providerThread: thread.currentProviderThread(),
        archive: true,
      });
      yield* archive;
      assert.equal((yield* Effect.flip(thread.resume()))._tag, "ProviderAdapterResumeThreadError");
      yield* archive;
      assert.equal(controller.requests().filter((r) => r.method === "thread/archive").length, 2);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});

it.effect("resumes a thread once the force-stopped app-server holding it has ended", () =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<void>();
    const refused = yield* Deferred.make<void>();
    let resumes = 0;
    const fake = yield* makeFakeCodexClient({
      onRequest: (method, params, _ctrl, fallback) => {
        if (method !== "thread/resume") return fallback();
        resumes++;
        if (Deferred.isDoneUnsafe(ended)) return fallback();
        const { threadId } = params as { readonly threadId: string };
        return Deferred.succeed(refused, undefined).pipe(
          Effect.andThen(
            Effect.fail(
              codexRpcError(method, -32600, `thread ${threadId} already has an active writer`),
            ),
          ),
        );
      },
    });
    let opened = 0;
    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory: {
        open: () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened++;
              return opened === 1;
            }),
            // The first app-server is frozen: it only ends once it is killed.
            (frozen) => (frozen ? Deferred.await(ended) : Effect.void),
          ).pipe(Effect.as(fake.client)),
      },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("force-stop-resume").pipe(
        Effect.orDie,
      ),
    });
    const threadId = ThreadId.make("thread-force-stop-resume");
    const open = adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-force-stop-resume"),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const frozenScope = yield* Scope.make();
    const frozen = yield* open.pipe(Effect.provideService(Scope.Scope, frozenScope));
    const providerThread = yield* frozen.ensureThread({
      threadId,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const closing = yield* Scope.close(frozenScope, Exit.void).pipe(
      Effect.forkChild({ startImmediately: true }),
    );

    const replacement = yield* open;
    const resuming = yield* replacement
      .resumeThread({
        providerThread,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(refused);
    assert.equal(resumes, 1);
    yield* Deferred.succeed(ended, undefined);
    yield* Fiber.join(closing);
    const resumed = yield* Fiber.join(resuming);
    assert.equal(resumed.nativeThreadRef?.nativeId, providerThread.nativeThreadRef?.nativeId);
    assert.equal(resumes, 2);
  }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
);
