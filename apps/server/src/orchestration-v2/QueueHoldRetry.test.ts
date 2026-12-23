import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const otherInstanceId = ProviderInstanceId.make("codex-other");
const otherModelSelection = { instanceId: otherInstanceId, model: "gpt-5.1-codex" };
const adapterFor = (id: ProviderInstanceId) =>
  ({
    instanceId: id,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Runs here never reach a provider"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "queue-hold-retry" },
        ProviderAdapterRegistry.layerFromAdapters([
          adapterFor(instanceId),
          adapterFor(otherInstanceId),
        ]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const transientFailure: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Bad Request",
  code: null,
  retryable: null,
};

const scheduledTaskId = ScheduledTaskId.make("task:queue-hold-retry");

/**
 * A thread whose first message runs and whose other messages wait behind it. Messages named
 * `other-…` go to the second provider; ones named `scheduled-…` come from one task's schedule,
 * and all but `scheduled-launch` start a fresh session.
 */
const queuedThread = (
  name: string,
  queued: ReadonlyArray<string>,
  /** The named message is the wake that told the thread its delegated task asked a question. */
  question?: { readonly key: string; readonly taskId: NodeId },
  first = "first",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make(`thread:queue-hold-retry:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId: ProjectId.make("project:queue-hold-retry"),
      title: "Retry",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
      createdBy: "user",
      creationSource: "web",
    });
    for (const [index, key] of [first, ...queued].entries()) {
      // Delivery order goes by request time, so each message needs its own.
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:message:${key}`),
        threadId,
        messageId: MessageId.make(`${threadId}:message:${key}`),
        text: key,
        attachments: [],
        modelSelection: key.startsWith("other-") ? otherModelSelection : modelSelection,
        dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        ...(key.startsWith("scheduled-") ? { scheduledTaskId } : {}),
        ...(key.startsWith("scheduled-") && key !== "scheduled-launch"
          ? { freshContext: true }
          : {}),
        ...(question?.key === key
          ? {
              notification: {
                source: { kind: "delegated_task" as const, taskIds: [question.taskId] },
                outcome: "updated" as const,
                summary: "Delegated task has a question",
              },
              createdBy: "agent" as const,
              creationSource: "server" as const,
            }
          : { createdBy: "user" as const, creationSource: "web" as const }),
      });
    }

    const projection = orchestrator.getThreadProjection(threadId);
    const runFor = (key: string) =>
      Effect.map(projection, ({ runs }) => {
        const run = runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:message:${key}`),
        );
        assert.isDefined(run);
        return run!;
      });
    const stateOf = (key: string) =>
      Effect.map(runFor(key), (run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`);
    const retry = Effect.map(projection, ({ thread }) => thread.queueHoldRetry ?? null);
    const retryEffects = sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId} AND effect_type = 'queue-hold.retry'
      ORDER BY rowid
    `.pipe(Effect.map((rows) => rows.map((row) => row.status)));
    /** No provider is attached, so the work a run asks of one is marked done instead. */
    const settleOtherEffects = sql`
      UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
      WHERE status = 'pending' AND effect_type != 'queue-hold.retry'
    `;
    /** Runs the retry if it is due, and returns how many effects ran. */
    const runDueRetry = settleOtherEffects.pipe(Effect.andThen(worker.drain(1)));

    let revision = 0;
    const errorEvent = (
      run: OrchestrationV2Run,
      key: string,
      id: string,
      now: DateTime.Utc,
      failure: OrchestrationV2ProviderFailure,
    ): OrchestrationV2DomainEvent => {
      // One item per failure class, so a later report supersedes an earlier one.
      const ordinal = run.ordinal * 100 + (failure.class === "usage_limit" ? 1 : 0);
      return {
        id: EventId.make(`${id}:error`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`${threadId}:${key}:error:${failure.class}`),
          type: "error",
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "failed",
          title: "Provider failure",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure,
        },
      };
    };
    /** Ends a run, then waits for the orchestrator to react to it by holding `heldKey`. */
    const end = (
      key: string,
      status: "completed" | "failed",
      options: {
        readonly heldKey?: string;
        readonly failure?: OrchestrationV2ProviderFailure;
      } = {},
    ) =>
      Effect.gen(function* () {
        const run: OrchestrationV2Run = yield* runFor(key);
        const now = yield* DateTime.now;
        const id = `${threadId}:${key}:${revision++}`;
        const scope = {
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        };
        const written = yield* eventSink.write({
          events: [
            ...(status === "failed"
              ? [errorEvent(run, key, id, now, options.failure ?? transientFailure)]
              : []),
            {
              ...scope,
              id: EventId.make(`${id}:${status}`),
              type: "run.updated",
              payload: { ...run, status, startedAt: now, completedAt: now },
            },
          ],
        });
        if (options.heldKey === undefined) return;
        const held = yield* runFor(options.heldKey);
        const seen = yield* eventSink
          .stream({ threadId, afterSequence: written.at(-1)!.sequence, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === held.id &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(seen));
      });

    const awaitStarting = (key: string) =>
      eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.userMessageId === MessageId.make(`${threadId}:message:${key}`) &&
            stored.event.payload.status === "starting",
        ),
        Stream.runHead,
      );

    const reportUsageLimit = (key: string) =>
      Effect.gen(function* () {
        const run = yield* runFor(key);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            errorEvent(run, key, `usage:${revision++}`, now, {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
            }),
          ],
        });
      });

    /** The task that asked the question finishes, which leaves its queued wake obsolete. */
    const finishTask = (taskId: NodeId) =>
      Effect.gen(function* () {
        const run = yield* runFor("first");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:task:${revision++}`),
              type: "subagent.updated",
              threadId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: run.id,
                parentNodeId: run.rootNodeId!,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Check it.",
                title: null,
                model: null,
                status: "completed",
                result: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      });

    /** Puts a message past the hold, as a wake that skips it would, so it is held again. */
    const releaseOne = (key: string) =>
      Effect.gen(function* () {
        const run = yield* runFor(key);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:${key}:release:${revision++}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: yield* DateTime.now,
              payload: { ...run, queueHeld: false },
            },
          ],
        });
      });

    return {
      threadId,
      end,
      stateOf,
      retry,
      retryEffects,
      settleOtherEffects,
      runDueRetry,
      awaitStarting,
      releaseOne,
      reportUsageLimit,
      runFor,
      finishTask,
    };
  });

const retryIn = (
  retry: { readonly retryAt: DateTime.Utc | null } | null,
  from: DateTime.Utc,
): number | null =>
  retry?.retryAt == null
    ? null
    : DateTime.toEpochMillis(retry.retryAt) - DateTime.toEpochMillis(from);

it.effect("retries a held queue after 30s, 2m and 5m, then waits for a person", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const thread = yield* queuedThread("ladder", ["second", "third", "fourth", "fifth"]);
    const ladder = [
      { failing: "first", next: "second", delayMs: 30_000 },
      { failing: "second", next: "third", delayMs: 120_000 },
      { failing: "third", next: "fourth", delayMs: 300_000 },
    ];

    for (const [index, step] of ladder.entries()) {
      const failedAt = yield* DateTime.now;
      yield* thread.end(step.failing, "failed", { heldKey: step.next });
      const scheduled = yield* thread.retry;
      assert.equal(scheduled?.status, "scheduled");
      assert.equal(scheduled?.attempt, index + 1);
      assert.equal(scheduled?.maxAttempts, 3);
      assert.equal(retryIn(scheduled, failedAt), step.delayMs);

      yield* TestClock.adjust(step.delayMs - 1);
      assert.equal(yield* thread.runDueRetry, 0);
      assert.equal(yield* thread.stateOf(step.next), "queued:held");
      yield* TestClock.adjust(1);
      assert.equal(yield* thread.runDueRetry, 1);
      assert.equal(yield* thread.stateOf(step.next), "starting");
      assert.equal((yield* thread.retry)?.status, "resumed");
    }

    yield* thread.end("fourth", "failed", { heldKey: "fifth" });
    const exhausted = yield* thread.retry;
    assert.equal(exhausted?.status, "exhausted");
    assert.isNull(exhausted?.retryAt);
    yield* TestClock.adjust("1 hour");
    assert.equal(yield* thread.runDueRetry, 0);
    assert.equal(yield* thread.stateOf("fifth"), "queued:held");

    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-after-ladder"),
      threadId: thread.threadId,
    });
    assert.equal(yield* thread.stateOf("fifth"), "starting");
    assert.equal((yield* thread.retry)?.status, "resumed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts the ladder again after a completed run", () =>
  Effect.gen(function* () {
    const thread = yield* queuedThread("restart", ["second", "third", "fourth"]);
    yield* thread.end("first", "failed", { heldKey: "second" });
    yield* TestClock.adjust("30 seconds");
    yield* thread.runDueRetry;
    yield* thread.end("second", "completed");
    // The completed run hands the queue straight to the next message.
    yield* thread.awaitStarting("third");
    yield* thread.end("third", "failed", { heldKey: "fourth" });
    assert.equal((yield* thread.retry)?.attempt, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps its place on the ladder after the outbox prunes the spent retry", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const thread = yield* queuedThread("pruned", ["second", "third"]);
    yield* thread.end("first", "failed", { heldKey: "second" });
    yield* TestClock.adjust("30 seconds");
    yield* thread.runDueRetry;
    yield* TestClock.adjust("8 days");
    yield* outbox.pruneSettled;
    assert.deepEqual(yield* thread.retryEffects, []);
    yield* thread.end("second", "failed", { heldKey: "third" });
    assert.equal((yield* thread.retry)?.attempt, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry that cannot resume when due leaves the queue to a person", () =>
  Effect.gen(function* () {
    const thread = yield* queuedThread("limited", ["second"]);
    yield* thread.end("first", "failed", { heldKey: "second" });
    // The same run turns out to have hit a usage limit while the retry waited.
    yield* thread.reportUsageLimit("first");
    yield* TestClock.adjust("30 seconds");
    assert.equal(yield* thread.runDueRetry, 1);
    assert.deepEqual(yield* thread.retryEffects, ["succeeded"]);
    const retry = yield* thread.retry;
    assert.equal(retry?.status, "stopped");
    assert.isNull(retry?.retryAt);
    assert.equal(yield* thread.stateOf("second"), "queued:held");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry does not start a message whose provider is still at its usage limit", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const thread = yield* queuedThread("other-limit", ["other-second", "other-third", "fourth"]);
    const now = yield* DateTime.now;
    yield* thread.end("first", "failed", {
      failure: {
        class: "usage_limit",
        message: "Usage limit reached.",
        code: null,
        retryable: true,
        resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
      },
    });
    // The second provider has no limit, so its message starts, and then fails for a moment.
    yield* thread.awaitStarting("other-second");
    yield* thread.end("other-second", "failed", { heldKey: "other-third" });
    assert.equal((yield* thread.retry)?.status, "scheduled");
    // The limited provider's message moves to the head while the retry waits.
    yield* orchestrator.dispatch({
      type: "queued-run.reorder",
      commandId: CommandId.make("move-limited-first"),
      threadId: thread.threadId,
      runId: (yield* thread.runFor("fourth")).id,
      beforeRunId: (yield* thread.runFor("other-third")).id,
    });

    yield* TestClock.adjust("30 seconds");
    assert.equal(yield* thread.runDueRetry, 1);
    assert.deepEqual(yield* thread.retryEffects, ["succeeded"]);
    assert.equal((yield* thread.retry)?.status, "stopped");
    assert.equal(yield* thread.stateOf("fourth"), "queued:held");
    assert.equal(yield* thread.stateOf("other-third"), "queued:held");

    // A person's Resume still decides for themselves.
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-limited"),
      threadId: thread.threadId,
    });
    assert.equal(yield* thread.stateOf("fourth"), "starting");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry judges the usage limit by the run that starts after obsolete wakes", () =>
  Effect.gen(function* () {
    const taskId = NodeId.make("node:queue-hold-retry:question");
    const thread = yield* queuedThread(
      "obsolete-wake",
      ["other-second", "other-question", "fourth"],
      { key: "other-question", taskId },
    );
    const now = yield* DateTime.now;
    yield* thread.end("first", "failed", {
      failure: {
        class: "usage_limit",
        message: "Usage limit reached.",
        code: null,
        retryable: true,
        resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
      },
    });
    yield* thread.awaitStarting("other-second");
    yield* thread.end("other-second", "failed", { heldKey: "other-question" });
    assert.equal((yield* thread.retry)?.status, "scheduled");
    // The question is settled while the retry waits: a start would cancel its wake first.
    yield* thread.finishTask(taskId);

    yield* TestClock.adjust("30 seconds");
    assert.equal(yield* thread.runDueRetry, 1);
    assert.deepEqual(yield* thread.retryEffects, ["succeeded"]);
    assert.equal((yield* thread.retry)?.status, "stopped");
    assert.equal(yield* thread.stateOf("fourth"), "queued:held");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["queued-run.cancel", "thread.delete"] as const)(
  "after %s leaves nothing held, the due retry closes without failing",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const thread = yield* queuedThread(type, ["second"]);
      yield* thread.end("first", "failed", { heldKey: "second" });
      const common = { commandId: CommandId.make(`empty:${type}`), threadId: thread.threadId };
      yield* orchestrator.dispatch(
        type === "thread.delete"
          ? { ...common, type }
          : { ...common, type, runId: (yield* thread.runFor("second")).id },
      );

      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* thread.runDueRetry, 1);
      assert.deepEqual(yield* thread.retryEffects, ["succeeded"]);
      if (type === "queued-run.cancel") {
        const retry = yield* thread.retry;
        assert.equal(retry?.status, "stopped");
        assert.isNull(retry?.retryAt);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("holding again for the same failure schedules no second retry", () =>
  Effect.gen(function* () {
    const thread = yield* queuedThread("repeat", ["second"]);
    yield* thread.end("first", "failed", { heldKey: "second" });
    yield* thread.releaseOne("second");
    yield* thread.end("first", "failed", { heldKey: "second" });
    assert.equal((yield* thread.retry)?.attempt, 1);
    assert.deepEqual(yield* thread.retryEffects, ["pending"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["queue.auto-retry.stop", "thread.stop"] as const)(
  "%s stops the scheduled retry and leaves the queue held",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const thread = yield* queuedThread(type, ["second"]);
      yield* thread.end("first", "failed", { heldKey: "second" });
      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make(`stop:${type}`),
        threadId: thread.threadId,
      });
      // Stopping what is already stopped is not an error.
      yield* orchestrator.dispatch({
        type: "queue.auto-retry.stop",
        commandId: CommandId.make(`stop-again:${type}`),
        threadId: thread.threadId,
      });
      const stopped = yield* thread.retry;
      assert.equal(stopped?.status, "stopped");
      assert.isNull(stopped?.retryAt);

      // The stop command cancels the effect; after a thread Stop it runs and finds nothing to do.
      yield* TestClock.adjust("1 hour");
      assert.equal(yield* thread.runDueRetry, type === "thread.stop" ? 1 : 0);
      assert.deepEqual(yield* thread.retryEffects, [
        type === "thread.stop" ? "succeeded" : "cancelled",
      ]);
      assert.equal(yield* thread.stateOf("second"), "queued:held");
      // Holding again for the same failure does not undo the person's Stop.
      yield* thread.releaseOne("second");
      yield* thread.end("first", "failed", { heldKey: "second" });
      assert.equal((yield* thread.retry)?.status, "stopped");
      assert.equal((yield* thread.retryEffects).length, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a waiting retry does not delay the thread's other work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const thread = yield* queuedThread("unblocked", ["second"]);
    yield* thread.end("first", "failed", { heldKey: "second" });
    yield* thread.settleOtherEffects;
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-before-retry"),
      threadId: thread.threadId,
    });
    assert.deepEqual(yield* thread.retryEffects, ["pending"]);
    const claimed = yield* outbox.claimNext({ workerId: "test" });
    assert.equal(Option.getOrUndefined(claimed)?.request.type, "provider-turn.start");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { class: "permission_error" as const, retryable: null },
  { class: "provider_error" as const, retryable: false },
])("leaves a $class failure (retryable: $retryable) to a person", (failure) =>
  Effect.gen(function* () {
    const thread = yield* queuedThread(`permanent:${failure.class}`, ["second"]);
    yield* thread.end("first", "failed", {
      heldKey: "second",
      failure: { ...transientFailure, ...failure },
    });
    assert.isNull(yield* thread.retry);
    assert.deepEqual(yield* thread.retryEffects, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a scheduled fresh run that fails for good does not hold its task's next occurrence",
  () =>
    Effect.gen(function* () {
      const thread = yield* queuedThread(
        "scheduled-fresh",
        ["user-follow-up", "scheduled-next"],
        undefined,
        "scheduled-launch",
      );
      yield* thread.end("scheduled-launch", "failed", {
        heldKey: "user-follow-up",
        failure: { ...transientFailure, retryable: false },
      });
      yield* thread.awaitStarting("scheduled-next");
      assert.equal(yield* thread.stateOf("user-follow-up"), "queued:held");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("another task's failure still holds a scheduled fresh run", () =>
  Effect.gen(function* () {
    const thread = yield* queuedThread("scheduled-after-user", ["scheduled-next"]);
    yield* thread.end("first", "failed", {
      heldKey: "scheduled-next",
      failure: { ...transientFailure, retryable: false },
    });
    assert.equal(yield* thread.stateOf("scheduled-next"), "queued:held");
  }).pipe(Effect.provide(layerTest)),
);
