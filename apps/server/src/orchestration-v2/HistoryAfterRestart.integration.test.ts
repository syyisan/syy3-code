import { assert, it } from "@effect/vitest";
import {
  ContextHandoffId,
  EventId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ScriptedThread from "./testkit/ScriptedThread.ts";

const threadId = ThreadId.make("thread:history-after-restart");
const turnRunning = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-turn.updated" && event.payload.status === "running";
const runStatus = (status: "starting" | "running") => (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" && event.payload.status === status;

it.effect("a message sent before the prompt a restart cut off carries its history", () =>
  Effect.gen(function* () {
    let starts = 0;
    const t = yield* ScriptedThread.make("history-after-restart", {
      holdStart: (turn) => {
        starts += 1;
        // The provider lost the session, so the prompt goes to a new one with the history in it.
        if (starts === 2)
          return Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: ProviderDriverKind.make("codex"),
              threadId: turn.threadId,
              providerThreadId: turn.providerThread.id,
              runId: turn.runId,
              cause: new EffectAcpErrors.AcpRequestError({
                code: -32_603,
                errorMessage: "Session not found",
                method: "session/load",
              }),
            }),
          );
        // Returns without offering the prompt, as a start the stopping server cut off does.
        return starts === 3 ? Effect.void : undefined;
      },
    });
    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* t.create(threadId);
      yield* t.run(threadId, "The login page is blue");
      yield* t.end(t.started[0]!, "completed");
      yield* t.settle(t.send(threadId, "Make it green"), runStatus("running"));
      const cut = t.started.at(-1)!;
      assert.match(cut.message.text, /The login page is blue[\s\S]*Make it green/);
      yield* recovery.reconcile("startup");
      yield* TestClock.adjust("1 second");

      // The new message starts ahead of the cut one, in the session that never got the history.
      yield* t.settle(t.send(threadId, "Make it red"), turnRunning);
      const newer = t.started.at(-1)!;
      assert.equal(
        newer.providerThread.nativeThreadRef?.nativeId,
        cut.providerThread.nativeThreadRef?.nativeId,
      );
      assert.match(newer.message.text, /The login page is blue[\s\S]*Make it red/);

      yield* t.settle(t.end(newer, "completed"), runStatus("starting"));
      assert.equal(t.started.at(-1)?.runId, cut.runId);
      assert.equal(t.started.at(-1)?.message.text, "Make it green");
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect("a session that ran the turns itself is not sent the summary a restart left behind", () =>
  Effect.gen(function* () {
    let cutPrompt = false;
    const t = yield* ScriptedThread.make("history-held-by-session", {
      holdStart: () => (cutPrompt ? Effect.void : undefined),
    });
    yield* Effect.gen(function* () {
      const events = yield* EventSink.EventSinkV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* t.create(threadId);
      yield* t.run(threadId, "The login page is blue");
      yield* t.end(t.started[0]!, "completed");
      yield* TestClock.adjust("1 second");
      cutPrompt = true;
      yield* t.settle(t.send(threadId, "Make it green"), runStatus("running"));
      const cut = t.started.at(-1)!;
      // The server stopped after it stored the summary, before it stored the session to replace.
      const now = yield* DateTime.now;
      const handoffId = ContextHandoffId.make("context-handoff:left-behind");
      yield* events.write({
        events: [
          {
            id: EventId.make("left-behind"),
            type: "context-handoff.updated",
            threadId,
            runId: cut.runId,
            occurredAt: now,
            payload: {
              id: handoffId,
              transferId: null,
              threadId,
              targetRunId: cut.runId,
              fromProviderThreadIds: [cut.providerThread.id],
              toProviderThreadId: cut.providerThread.id,
              coveredRunOrdinals: { from: 1, to: 1 },
              strategy: "full_thread_summary",
              status: "ready",
              summaryMessageId: null,
              summaryText: "A summary of the blue login page",
              createdByProviderInstanceId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* recovery.reconcile("startup");
      yield* TestClock.adjust("1 second");
      cutPrompt = false;

      yield* t.settle(t.send(threadId, "Make it red"), turnRunning);
      assert.equal(t.started.at(-1)?.message.text, "Make it red");
      assert.deepEqual(
        (yield* t.projection(threadId)).contextHandoffs.map(({ id, status }) => [id, status]),
        [[handoffId, "superseded"]],
      );
    }).pipe(Effect.provide(t.layer));
  }),
);
