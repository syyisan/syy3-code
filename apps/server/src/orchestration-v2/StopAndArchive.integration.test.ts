import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "./Orchestrator.ts";
import * as ScriptedThread from "./testkit/ScriptedThread.ts";

const threadId = ThreadId.make("thread:stop-and-archive");
const statuses = ({ runs }: OrchestrationV2ThreadProjection) =>
  runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`);
const shellActiveRunId = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadShell(threadId))?.activeRunId ?? null;
});

it.effect("archiving a thread stops its running turn as Stop does", () =>
  Effect.gen(function* () {
    const t = yield* ScriptedThread.make("archive-running-turn");
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.run(threadId, "keep working");
      yield* t.settle(
        t.dispatch({ type: "thread.archive", commandId: CommandId.make("archive"), threadId }),
        (event) => event.type === "run.updated" && event.payload.status === "interrupted",
      );
      // A detach's plain interrupt would leave a provider's background work running.
      assert.isTrue(t.interrupts[0]?.requestRuntimeRestart);

      assert.deepEqual(statuses(yield* t.projection(threadId)), ["interrupted"]);
      yield* t.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive"),
        threadId,
      });
      assert.isNull(yield* shellActiveRunId);
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect("archiving a thread whose turn is starting never starts it", () =>
  Effect.gen(function* () {
    const t = yield* ScriptedThread.make("archive-starting-turn");
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.send(threadId, "start");
      assert.deepEqual(statuses(yield* t.projection(threadId)), ["starting"]);
      yield* t.dispatch({ type: "thread.archive", commandId: CommandId.make("archive"), threadId });
      yield* t.drain;

      assert.deepEqual(statuses(yield* t.projection(threadId)), ["interrupted"]);
      assert.isEmpty(t.started);
      yield* t.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive"),
        threadId,
      });
      assert.isNull(yield* shellActiveRunId);
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect.each([{ queued: false }, { queued: true }])(
  "an answer to an async question waits for Stop to settle (queued message: $queued)",
  ({ queued }) =>
    Effect.gen(function* () {
      const t = yield* ScriptedThread.make(`answer-while-stopping-${queued}`);
      yield* Effect.gen(function* () {
        yield* t.create(threadId);
        yield* t.run(threadId, "first");
        const turn = t.started[0]!;
        const now = yield* DateTime.now;
        const requestId = RuntimeRequestId.make("question");
        const nodeId = NodeId.make("node:question");
        const at = { threadId, runId: turn.runId, nodeId };
        yield* t.settle(
          t.emit(
            {
              type: "node.updated",
              driver: t.driver,
              node: {
                id: nodeId,
                threadId,
                runId: turn.runId,
                parentNodeId: turn.rootNodeId,
                rootNodeId: turn.rootNodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: turn.providerThread.id,
                providerTurnId: t.providerTurnId(turn),
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              type: "runtime_request.updated",
              driver: t.driver,
              threadId,
              runtimeRequest: {
                id: requestId,
                nodeId,
                providerTurnId: t.providerTurnId(turn),
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              type: "turn_item.updated",
              driver: t.driver,
              turnItem: {
                ...at,
                id: TurnItemId.make("item:question"),
                providerThreadId: turn.providerThread.id,
                providerTurnId: t.providerTurnId(turn),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 200,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request",
                requestId,
                responseMode: "message",
                questions: [{ id: "q", header: "Confirm", question: "Continue?", options: [] }],
              },
            },
          ),
          (event) =>
            event.type === "turn-item.updated" && event.payload.type === "user_input_request",
        );
        if (queued) yield* t.send(threadId, "already queued");
        yield* t.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: turn.runId,
          holdQueue: true,
        });
        yield* t.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("answer"),
          threadId,
          requestId,
          answers: { q: "Yes" },
        });
        assert.deepEqual(
          statuses(yield* t.projection(threadId)),
          queued ? ["running", "queued:held", "queued:held"] : ["running", "queued"],
        );

        yield* t.settle(
          Effect.void,
          (event) => event.type === "run.updated" && event.payload.status === "interrupted",
        );
        yield* (yield* Orchestrator.OrchestratorV2).resumeQueuedRuns;
        yield* t.drain;
        if (queued) {
          assert.lengthOf(t.started, 1);
        } else {
          assert.match(t.started[1]?.message.text ?? "", /Continue\?\nYes/);
        }
      }).pipe(Effect.provide(t.layer));
    }),
);

it.effect.each([
  { answered: false, name: "hides the recovery row when no prompt reached the lost session" },
  { answered: true, name: "shows the recovery row when the lost session held a conversation" },
])("$name", ({ answered }) =>
  Effect.gen(function* () {
    let sessionLost = false;
    const starting = yield* Deferred.make<void>();
    const t = yield* ScriptedThread.make(`stopped-start-lost-session-${answered}`, {
      resumeThread: ({ providerThread }) =>
        sessionLost
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver: providerThread.driver,
                providerSessionId: providerThread.providerSessionId!,
                providerThreadId: providerThread.id,
              }),
            )
          : Effect.succeed(providerThread),
      holdStart: (turn) =>
        turn.message.text.endsWith("First stopped")
          ? Deferred.succeed(starting, undefined).pipe(Effect.andThen(Effect.never))
          : undefined,
      layer: { runEffectWorker: true },
    });
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      if (answered) {
        yield* t.run(threadId, "Baseline");
        yield* t.end(t.started[0]!, "completed");
      }
      yield* t.send(threadId, "First stopped");
      yield* Deferred.await(starting);
      yield* t.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: t.started.at(-1)!.runId,
      });
      sessionLost = true;
      yield* t.run(threadId, "Second message");

      assert.match(t.started.at(-1)!.message.text, /First stopped[\s\S]*Second message$/);
      const { turnItems } = yield* t.projection(threadId);
      assert.equal(
        turnItems.some((item) => item.type === "handoff"),
        answered,
      );
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect("a closed event stream ends the reply and compaction it left open", () =>
  Effect.gen(function* () {
    const t = yield* ScriptedThread.make("stream-eof", {
      layer: { responseStreamingMode: "paragraph" },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* t.create(threadId);
      yield* t.run(threadId, "work");
      const turn = t.started[0]!;
      const now = yield* DateTime.now;
      const base = {
        threadId,
        runId: turn.runId,
        providerThreadId: turn.providerThread.id,
        providerTurnId: t.providerTurnId(turn),
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const messageId = MessageId.make("message:reply");
      const nodeId = NodeId.make("node:reply");
      yield* t.settle(
        t.emit(
          {
            type: "node.updated",
            driver: t.driver,
            node: {
              id: nodeId,
              threadId,
              runId: turn.runId,
              parentNodeId: turn.rootNodeId,
              rootNodeId: turn.rootNodeId,
              kind: "assistant_message",
              status: "running",
              countsForRun: false,
              providerThreadId: turn.providerThread.id,
              providerTurnId: t.providerTurnId(turn),
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            type: "message.updated",
            driver: t.driver,
            message: {
              id: messageId,
              threadId,
              runId: turn.runId,
              nodeId,
              createdBy: "agent",
              creationSource: "provider",
              role: "assistant",
              text: "Shown.\n\nHeld back",
              attachments: [],
              streaming: true,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            type: "turn_item.updated",
            driver: t.driver,
            turnItem: {
              ...base,
              id: TurnItemId.make("item:reply"),
              nodeId,
              ordinal: 200,
              type: "assistant_message",
              messageId,
              text: "Shown.\n\nHeld back",
              streaming: true,
            },
          },
          {
            type: "turn_item.updated",
            driver: t.driver,
            turnItem: {
              ...base,
              id: TurnItemId.make("item:compaction"),
              nodeId: turn.rootNodeId,
              ordinal: 300,
              type: "compaction",
              driver: t.driver,
            },
          },
        ),
        (event) => event.type === "turn-item.updated" && event.payload.type === "compaction",
      );
      const failed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((event) => event.type === "run.updated" && event.payload.status === "failed"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* t.endStream;
      yield* Fiber.join(failed);

      const { messages, nodes, turnItems } = yield* t.projection(threadId);
      assert.deepEqual(
        messages.filter((message) => message.role === "assistant").map((item) => item.streaming),
        [false],
      );
      assert.equal(nodes.find((node) => node.id === nodeId)?.status, "interrupted");
      assert.deepEqual(
        turnItems.flatMap((item) =>
          item.type === "assistant_message" || item.type === "compaction" ? [item.status] : [],
        ),
        ["interrupted", "interrupted"],
      );
    }).pipe(Effect.provide(t.layer));
  }),
);

it.effect("a /compact on a nearly full thread makes room for the handoff that follows it", () =>
  Effect.gen(function* () {
    const t = yield* ScriptedThread.make("compact-handoff-budget");
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.run(threadId, "Fill the context window");
      yield* t.reportUsage(t.started[0]!, 195_000);
      yield* t.end(t.started[0]!, "completed");
      yield* TestClock.adjust("1 second");
      yield* t.run(threadId, "Interrupted work before compact");
      yield* t.end(t.started[1]!, "interrupted", { promptDropped: true });
      yield* TestClock.adjust("1 second");
      yield* t.run(threadId, "/compact");
      yield* t.end(t.started[2]!, "completed");
      yield* t.run(threadId, "Continue after compact");

      const sent = t.started[3]!;
      assert.match(
        sent.message.text,
        /Interrupted work before compact[\s\S]*Continue after compact/,
      );
      // A freshly compacted session must not be discarded as full.
      assert.equal(
        sent.providerThread.nativeThreadRef?.nativeId,
        t.started[0]!.providerThread.nativeThreadRef?.nativeId,
      );
    }).pipe(Effect.provide(t.layer));
  }),
);
