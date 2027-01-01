import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ScriptedThread from "./testkit/ScriptedThread.ts";

const threadId = ThreadId.make("thread:restart-and-queue");
const turnRunning = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-turn.updated" && event.payload.status === "running";
const runStarting = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" && event.payload.status === "starting";
const statuses = ({ runs }: OrchestrationV2ThreadProjection) =>
  runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`);

it.effect.each([{ sentBy: "the user" }, { sentBy: "a client on return" }] as const)(
  "a /compact from $sentBy that restarts cut finishes before its queue drains",
  ({ sentBy }) =>
    Effect.gen(function* () {
      const t = yield* ScriptedThread.make(`restart-compact-${sentBy.replaceAll(" ", "-")}`, {
        layer: { runEffectWorker: false, continueThreadsAfterServerUpdate: true },
      });
      yield* Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* t.create(threadId);
        yield* t.run(threadId, "hello");
        yield* t.end(t.started[0]!, "completed");
        yield* t.settle(
          t.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("compact"),
            threadId,
            messageId: MessageId.make("message:compact"),
            text: "/compact",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
            ...(sentBy === "the user" ? {} : { idleCompaction: "onReturn" as const }),
          }),
          turnRunning,
        );
        yield* t.send(threadId, "first");
        yield* t.send(threadId, "second");
        for (const starts of [3, 4]) {
          yield* t.settle(
            recovery.reconcile("startup").pipe(Effect.andThen(TestClock.adjust("1 second"))),
            turnRunning,
          );
          assert.lengthOf(t.started, starts);
          assert.equal(t.started.at(-1)?.message.text, "/compact");
        }
        assert.deepEqual(
          statuses(yield* t.projection(threadId)).filter((status) => status.startsWith("queued")),
          ["queued:held", "queued:held"],
        );

        yield* t.settle(t.end(t.started.at(-1)!, "completed"), runStarting);
        assert.equal(t.started.at(-1)?.message.text, "first");
        yield* t.settle(t.end(t.started.at(-1)!, "completed"), runStarting);
        assert.equal(t.started.at(-1)?.message.text, "second");
      }).pipe(Effect.provide(t.layer));
    }),
);

it.effect.each([{ edit: false }, { edit: true }])(
  "sends a waiting steer with the first prompt and preserves an in-flight edit ($edit)",
  ({ edit }) =>
    Effect.gen(function* () {
      const steered: Array<string> = [];
      const offered = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const t = yield* ScriptedThread.make("steer-before-start", {
        holdStart: () =>
          edit
            ? Deferred.succeed(offered, undefined).pipe(Effect.andThen(Deferred.await(accepted)))
            : undefined,
        steerTurn: (input) => Effect.sync(() => void steered.push(input.message.text)),
      });
      yield* Effect.gen(function* () {
        yield* t.create(threadId);
        yield* t.send(threadId, "Fix the login page.");
        const run = (yield* t.projection(threadId)).runs[0]!;
        yield* t.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Keep the old URL.",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "steer_active", targetRunId: run.id },
          createdBy: "user",
          creationSource: "web",
        });
        const waiting = (yield* t.projection(threadId)).runs[1]!;
        assert.equal(waiting.steerWhenReadyRunId, run.id);

        const edited = "Redirect the old URL.";
        if (edit) {
          const starting = yield* t.drain.pipe(Effect.forkChild);
          yield* Deferred.await(offered);
          yield* t.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit-steer"),
            threadId,
            runId: waiting.id,
            text: edited,
          });
          yield* t.settle(
            t
              .reportUsage(t.started[0]!, 1)
              .pipe(
                Effect.andThen(Deferred.succeed(accepted, undefined)),
                Effect.andThen(Fiber.join(starting)),
              ),
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === waiting.id &&
              event.payload.status === "cancelled",
          );
        } else {
          yield* t.settle(t.drain, turnRunning);
        }
        assert.deepEqual(
          t.started.map((turn) => turn.message.text),
          ["Fix the login page.\n\nKeep the old URL."],
        );
        assert.deepEqual(steered, edit ? [edited] : []);
        const projection = yield* t.projection(threadId);
        assert.deepEqual(statuses(projection), ["running", "cancelled"]);
        assert.deepEqual(
          projection.visibleTurnItems.flatMap(({ item }) =>
            item.type === "user_message" ? [[item.runId, item.text]] : [],
          ),
          [
            [run.id, "Fix the login page."],
            [run.id, edit ? edited : "Keep the old URL."],
          ],
        );
      }).pipe(Effect.provide(t.layer));
    }),
);

it.effect("Send now still runs a held message next when its steer is declined", () =>
  Effect.gen(function* () {
    const t = yield* ScriptedThread.make("send-now-held", {
      steerTurn: ({ providerThread, providerTurnId }) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver: ProviderDriverKind.make("codex"),
            providerThreadId: providerThread.id,
            providerTurnId,
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const events = yield* EventSink.EventSinkV2;
      yield* t.create(threadId);
      yield* t.run(threadId, "active");
      yield* t.send(threadId, "follow-up");
      yield* t.send(threadId, "still held");
      const queued = (yield* t.projection(threadId)).runs.filter((run) => run.status === "queued");
      yield* events.write({
        events: queued.map((run) => ({
          id: EventId.make(`hold:${run.id}`),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt: run.requestedAt,
          payload: { ...run, queueHeld: true },
        })),
      });
      yield* t.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("send-now"),
        threadId,
        queuedRunId: queued[0]!.id,
        targetRunId: t.started[0]!.runId,
      });
      yield* t.drain;
      yield* t.settle(t.end(t.started[0]!, "completed"), runStarting);
      assert.deepEqual(
        t.started.map((turn) => turn.message.text),
        ["active", "follow-up"],
      );
      const held = (yield* t.projection(threadId)).runs.filter((run) => run.status === "queued");
      assert.deepEqual(
        held.map((run) => run.queueHeld),
        [true],
      );
    }).pipe(Effect.provide(t.layer));
  }),
);
