import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ScriptedThread from "./testkit/ScriptedThread.ts";

const threadId = ThreadId.make("thread:last-result");
const turnRunning = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-turn.updated" && event.payload.status === "running";

const make = Effect.fnUntraced(function* (name: string) {
  const t = yield* ScriptedThread.make(name);
  const command = (type: "thread.mark-unread" | "thread.settle", id: string) =>
    t.dispatch({ type, commandId: CommandId.make(id), threadId });
  const sendCheck = (text: string) =>
    t.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${text}`),
      threadId,
      messageId: MessageId.make(`message:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("schedule:quiet"),
    });
  const complete = TestClock.adjust("1 minute").pipe(
    Effect.andThen(Effect.suspend(() => t.end(t.started.at(-1)!, "completed"))),
  );
  const fail = Effect.suspend(() => {
    const turn: ProviderAdapter.ProviderAdapterV2TurnInput = t.started.at(-1)!;
    return t.settle(
      t.emit({
        type: "turn.terminal",
        driver: t.driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId: t.providerTurnId(turn),
        runOrdinal: turn.runOrdinal,
        failureItemOrdinal: 1,
        status: "failed",
        failure: {
          class: "provider_error",
          message: "Provider failed",
          code: "provider_failed",
          retryable: null,
        },
        threadDisposition: "reusable",
      }),
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        event.payload.status === "failed",
    );
  });
  return {
    ...t,
    command,
    sendCheck,
    complete,
    fail,
    startCheck: (text: string) => t.settle(sendCheck(text), turnRunning),
    /** The shell from memory and from SQL, which must agree on the last result. */
    lastResult: Effect.gen(function* () {
      const projection = yield* t.projection(threadId);
      const memory = ProjectionStore.threadShellFromProjection(projection);
      const stored = yield* (yield* Orchestrator.OrchestratorV2).getThreadShell(threadId);
      assert.isTrue(memory.latestRunQuiet);
      assert.isTrue(stored?.latestRunQuiet);
      assert.deepEqual(stored?.lastResultAt ?? null, memory.lastResultAt ?? null);
      return { projection, shell: memory, at: memory.lastResultAt ?? null };
    }),
  };
});

it.effect("scheduled checks with no reply keep the last result until the thread settles", () =>
  Effect.gen(function* () {
    const t = yield* make("quiet-run-keeps-result");
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.run(threadId, "report");
      yield* t.complete;
      for (const check of ["check 1", "check 2"]) {
        yield* t.startCheck(check);
        yield* t.complete;
      }
      const first = yield* t.lastResult;
      assert.isNotNull(first.at);
      assert.deepEqual(first.at, first.projection.runs[0]?.completedAt);

      yield* t.command("thread.mark-unread", "unread");
      const { thread } = yield* t.projection(threadId);
      assert.deepEqual(thread.lastVisitedAt, DateTime.subtract(first.at!, { milliseconds: 1 }));

      // This report ends while the next check already waits in the queue.
      yield* t.run(threadId, "second report");
      yield* t.sendCheck("check 3");
      yield* TestClock.adjust("1 minute");
      yield* t.settle(
        t.end(t.started.at(-1)!, "completed"),
        (event) => event.type === "run.updated" && event.payload.status === "starting",
      );
      yield* t.complete;
      const second = yield* t.lastResult;
      assert.deepEqual(second.at, second.projection.runs[3]?.completedAt);

      yield* t.command("thread.settle", "settle");
      yield* TestClock.adjust("1 minute");
      yield* t.startCheck("check 4");
      yield* t.complete;
      assert.isNull((yield* t.lastResult).at);
      const rejected = yield* Effect.flip(t.command("thread.mark-unread", "unread again"));
      assert.match(
        String((rejected as { cause?: unknown }).cause),
        /has no completed run to mark unread/,
      );
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect("a scheduled check with no reply keeps an unseen failure of the run before it", () =>
  Effect.gen(function* () {
    const t = yield* make("quiet-run-keeps-failure");
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.run(threadId, "hello");
      yield* t.complete;
      yield* t.startCheck("check 1");
      yield* TestClock.adjust("1 minute");
      yield* t.fail;
      yield* t.startCheck("check 2");
      yield* t.complete;
      const { projection, at } = yield* t.lastResult;
      assert.equal(projection.runs[1]?.status, "failed");
      assert.isNotNull(at);
      assert.deepEqual(at, projection.runs[1]?.completedAt);
    }).pipe(Effect.provide(t.layer));
  }),
);
