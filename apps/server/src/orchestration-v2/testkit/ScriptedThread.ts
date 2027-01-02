import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ServerCommand,
  type ProviderSessionId,
  type RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const providerTurnId = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
  ProviderTurnId.make(`provider-turn:${turn.attemptId}`);

/** A provider whose turns run until the test or Stop ends them, and commands to drive it. */
export const make = Effect.fn("ScriptedThread.make")(function* (
  name: string,
  options: {
    readonly resumeThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"];
    /** Runs in place of the start that would report the turn as running. */
    readonly holdStart?: (
      turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> | undefined;
    readonly steerTurn?: ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"];
    readonly layer?: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2];
  } = {},
) {
  const cwd = yield* checkpointWorkspace(name);
  const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
  const closedSessions: Array<ProviderSessionId> = [];
  let nativeThreads = 0;
  const usage = new Map<RunAttemptId, OrchestrationV2ProviderTurn["tokenUsage"]>();
  const interrupts: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
  let events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done> | undefined;

  const turnUpdated = Effect.fnUntraced(function* (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    status: OrchestrationV2ProviderTurn["status"],
  ) {
    const now = yield* DateTime.now;
    return {
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        id: providerTurnId(turn),
        providerThreadId: turn.providerThread.id,
        nodeId: turn.rootNodeId,
        runAttemptId: turn.attemptId,
        nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
        ordinal: turn.providerTurnOrdinal,
        status,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        ...(usage.has(turn.attemptId) ? { tokenUsage: usage.get(turn.attemptId) } : {}),
      },
    } satisfies ProviderAdapter.ProviderAdapterV2Event;
  });

  const startTurn = Effect.fnUntraced(function* (turn: ProviderAdapter.ProviderAdapterV2TurnInput) {
    started.push(turn);
    const held = options.holdStart?.(turn);
    if (held !== undefined) return yield* held;
    if (turn.onPromptOffer !== undefined) yield* turn.onPromptOffer;
    yield* Queue.offer(events!, yield* turnUpdated(turn, "running"));
  });

  const offerEnd = Effect.fnUntraced(function* (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    status: "completed" | "interrupted",
    terminal: { readonly promptDropped?: true } = {},
  ) {
    yield* Queue.offerAll(events!, [
      yield* turnUpdated(turn, status),
      {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId: providerTurnId(turn),
        runOrdinal: turn.runOrdinal,
        status,
        failure: null,
        threadDisposition: "reusable",
        ...terminal,
      },
    ]);
  });

  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const opened = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        events = opened;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => closedSessions.push(input.providerSessionId)),
        );
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(opened),
          ensureThread: ({ threadId }) =>
            Effect.sync(() => ({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadId}:${++nativeThreads}`,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            })),
          resumeThread:
            options.resumeThread ?? (({ providerThread }) => Effect.succeed(providerThread)),
          startTurn,
          compactThread: startTurn,
          steerTurn: options.steerTurn ?? (() => Effect.void),
          interruptTurn: (interrupt) =>
            Effect.gen(function* () {
              interrupts.push(interrupt);
              const turn = started.findLast(
                (candidate) => providerTurnId(candidate) === interrupt.providerTurnId,
              );
              if (turn !== undefined) yield* offerEnd(turn, "interrupted");
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };

  const dispatch = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    return yield* (yield* Orchestrator.OrchestratorV2).dispatch(command);
  });
  const drain = Effect.gen(function* () {
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
  });
  /** Runs `act`, waits until a matching event is stored, and settles the effects it queued. */
  const settle = <E, R>(
    act: Effect.Effect<unknown, E, R>,
    until: (event: OrchestrationV2DomainEvent) => boolean,
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seen = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(until),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* act;
      yield* drain;
      yield* Fiber.join(seen);
      yield* drain;
    });
  const emit = (...sent: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    Effect.suspend(() => Queue.offerAll(events!, sent));

  const send = (threadId: ThreadId, text: string, commandId = `send:${text}`) =>
    dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(commandId),
      threadId,
      messageId: MessageId.make(`message:${commandId}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });

  return {
    driver,
    started,
    closedSessions,
    interrupts,
    drain,
    dispatch,
    settle,
    emit,
    offerEnd,
    send,
    providerTurnId,
    projection: Effect.fnUntraced(function* (threadId: ThreadId) {
      return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    }),
    create: (threadId: ThreadId) =>
      dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      }),
    /** Sends a message and waits for its turn to run. */
    run: (threadId: ThreadId, text: string) =>
      settle(
        send(threadId, text),
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
    /** Reports how full a running turn's context is, out of 200,000 tokens. */
    reportUsage: Effect.fnUntraced(function* (
      turn: ProviderAdapter.ProviderAdapterV2TurnInput,
      usedTokens: number,
    ) {
      usage.set(turn.attemptId, {
        usedTokens,
        maxTokens: 200_000,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* emit(yield* turnUpdated(turn, "running"));
    }),
    /** Ends a started turn and waits for its run to settle. */
    end: (
      turn: ProviderAdapter.ProviderAdapterV2TurnInput,
      status: "completed" | "interrupted",
      terminal: { readonly promptDropped?: true } = {},
    ) =>
      settle(
        offerEnd(turn, status, terminal),
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === status,
      ),
    /** Ends the provider's event stream, as its process does when it dies. */
    endStream: Effect.suspend(() => Queue.end(events!)),
    layer: ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerSingle(adapter),
      { runEffectWorker: false, ...options.layer },
    ),
  };
});
