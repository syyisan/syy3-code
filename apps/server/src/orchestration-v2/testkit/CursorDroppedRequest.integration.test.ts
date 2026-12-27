import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2StoredEvent,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CursorAdapterV2Testkit from "../Adapters/CursorAdapterV2.testkit.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import { CURSOR_MODEL_SELECTION } from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:cursor-dropped-request");
const AGENT_ID = "cursor-dropped-request-agent";

/** What Cursor does with a run: end it, hold it with or without a checkpoint, or never get as far as opening the agent. */
type RunPlan = "finish" | "hold" | "hold-checkpointed" | "unopened";
type PlannedRestart = { readonly kind: "continue" | "resend"; readonly plan: RunPlan };

type Step =
  | { readonly type: "send"; readonly text: string; readonly plan: RunPlan }
  /** Reaches the running turn, or waits behind it until the user resumes the queue after the restart. */
  | { readonly type: "steer" | "queue"; readonly text: string }
  | { readonly type: "resume"; readonly plan: RunPlan }
  | { readonly type: "stop" }
  /** Cursor's store cannot be read the next time it is asked about a run. */
  | { readonly type: "unreadable" }
  | { readonly type: "await-recovery" }
  /** The server dies here; `planned` lets it prepare its own continuation or resend first. */
  | { readonly type: "restart"; readonly planned?: PlannedRestart };

const send = (text: string, plan: RunPlan = "hold"): Step => ({ type: "send", text, plan });
const stop: Step = { type: "stop" };
const restart: Step = { type: "restart" };

/** Cursor's own store, which outlives the server: only a checkpointed run stays in the conversation. */
const makeCursorStore = Effect.fn("makeCursorStore")(function* () {
  const checkpointed = new Set<string>();
  const history: Array<string> = [];
  const views: Array<string> = [];
  const plans: Array<RunPlan> = [];
  const unreadable = yield* Ref.make(false);
  const openBlocked = yield* Deferred.make<void>();
  const steered = yield* Queue.unbounded<string>();
  const session: CursorAgentSdk.CursorAgentSdkSession = {
    agentId: AGENT_ID,
    listMessages: Effect.succeed([]),
    close: Effect.void,
    runCheckpointed: (runId) =>
      Effect.flatMap(Ref.getAndSet(unreadable, false), (fails) =>
        fails
          ? Effect.fail(
              new CursorAgentSdk.CursorAgentSdkRunnerError({
                method: "agent.run.get",
                cause: "store is locked",
              }),
            )
          : Effect.succeed(runId === undefined ? checkpointed.size > 0 : checkpointed.has(runId)),
      ),
    send: (input) =>
      Effect.gen(function* () {
        yield* (input.onPromptReady ?? Effect.void).pipe(Effect.orDie);
        const plan = plans.shift() ?? "finish";
        const message = typeof input.message === "string" ? input.message : input.message.text;
        const runId = `cursor-dropped-request-run-${views.length + 1}`;
        views.push([...history, message].join("\n"));
        if (plan !== "hold") {
          checkpointed.add(runId);
          history.push(message);
        }
        const ended = yield* Deferred.make<"finished" | "cancelled">();
        if (plan === "finish") yield* Deferred.succeed(ended, "finished");
        return {
          agentId: AGENT_ID,
          runId,
          wait: Deferred.await(ended).pipe(
            Effect.map((status) => ({
              id: runId,
              requestId: `request-${runId}`,
              status,
              model: { id: CURSOR_MODEL_SELECTION.model },
              durationMs: 1,
            })),
          ),
          cancel: Deferred.succeed(ended, "cancelled"),
          steer: (text) =>
            Queue.offer(steered, text).pipe(Effect.as("complete_delivered" as const)),
        };
      }),
  };
  return {
    plans,
    views,
    openBlocked,
    steered,
    unreadable,
    runner: {
      assertComplete: Effect.void,
      open: () =>
        Effect.suspend(() => {
          if (plans[0] !== "unopened") return Effect.succeed(session);
          plans.shift();
          return Deferred.succeed(openBlocked, undefined).pipe(Effect.andThen(Effect.never));
        }),
    },
  };
});

const runSteps = Effect.fn("runSteps")(function* (steps: ReadonlyArray<Step>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cursor-dropped-request-" });
  const cwd = yield* checkpointWorkspace("cursor-dropped-request");
  const store = yield* makeCursorStore();
  const continues = steps.some((step) => step.type === "restart" && step.planned !== undefined);
  let boot = 0;
  let sends = 0;
  let restartSource: RunId | undefined;
  let queuedRun: RunId | undefined;
  const databasePath = (index: number) => path.join(directory, `state-${index}.sqlite`);

  const layerServer = (
    index: number,
    options: { readonly recoverOnStartup?: boolean; readonly runEffectWorker?: boolean },
  ) => {
    const databaseLayer = SqlitePersistence.layerFromPath(databasePath(index)).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Layer.merge(
      ProviderReplayHarness.layerWithRegistry(
        {
          name: "cursor-dropped-request",
          runtimePolicyOverride: {
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        CursorAdapterV2Testkit.layer(
          {
            provider: CursorAgentSdk.CURSOR_PROVIDER,
            protocol: CursorAgentSdk.CURSOR_AGENT_SDK_PROTOCOL,
            version: "test",
            scenario: "cursor-dropped-request",
            entries: [],
          },
          { runner: store.runner },
        ),
        { ...options, databaseLayer, continueThreadsAfterServerUpdate: continues },
      ),
      databaseLayer,
    );
  };
  const awaitEvent = <A>(select: (event: OrchestrationV2StoredEvent["event"]) => A | undefined) =>
    Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator.streamStoredEvents.pipe(
        Stream.map(({ event }) => select(event)),
        Stream.filter((result) => result !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
    );
  const awaitRun = Effect.fn("awaitRun")(function* (runId: RunId, plan: RunPlan) {
    if (plan === "unopened") return yield* Deferred.await(store.openBlocked);
    yield* awaitEvent((event) =>
      event.type === "provider-turn.updated" &&
      event.runId === runId &&
      event.payload.nativeTurnRef !== null &&
      (plan !== "finish" || event.payload.status === "completed")
        ? event.payload.id
        : undefined,
    );
    if (plan !== "finish") return;
    yield* awaitEvent((event) =>
      event.type === "run.updated" &&
      event.payload.id === runId &&
      event.payload.status === "completed"
        ? event.payload.id
        : undefined,
    );
    yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
  });
  const awaitContinuation = (sourceRunId: RunId) =>
    awaitEvent((event) =>
      event.type === "run.created" && event.payload.restartContinuationOfRunId === sourceRunId
        ? event.payload.id
        : undefined,
    );
  const dispatch = Effect.fn("dispatch")(function* (input: {
    readonly text: string;
    readonly plan: RunPlan;
    readonly resumes?: RunId;
    readonly mode?:
      | { readonly type: "steer_active"; readonly targetRunId: RunId }
      | { readonly type: "queue_after_active" };
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    sends += 1;
    if (input.mode === undefined) store.plans.push(input.plan);
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:cursor-dropped-request:${sends}`),
      threadId,
      messageId: MessageId.make(`message:cursor-dropped-request:${sends}`),
      text: input.text,
      attachments: [],
      modelSelection: CURSOR_MODEL_SELECTION,
      dispatchMode: input.mode ?? { type: "start_immediately" },
      ...(input.resumes === undefined ? {} : { manualContinuationOfRunId: input.resumes }),
    });
    if (input.mode?.type === "steer_active") return;
    const created = storedEvents
      .map(({ event }) => event)
      .find((event) => event.type === "run.created");
    assert.exists(created);
    const runId = created!.payload.id;
    if (input.mode === undefined) yield* awaitRun(runId, input.plan);
    return runId;
  });

  const lives = steps.reduce<Array<Array<Step>>>(
    (all, step) => {
      all.at(-1)!.push(step);
      if (step.type === "restart") all.push([]);
      return all;
    },
    [[]],
  );
  for (const life of lives) {
    const resumed =
      boot === 0 ? undefined : steps.filter((step) => step.type === "restart")[boot - 1];
    if (resumed?.type === "restart" && resumed.planned !== undefined)
      store.plans.push(resumed.planned.plan);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      if (boot === 0)
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:cursor-dropped-request:create"),
          threadId,
          projectId: ProjectId.make("project:cursor-dropped-request"),
          title: "Cursor dropped request",
          modelSelection: CURSOR_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      if (resumed?.type === "restart" && resumed.planned !== undefined) {
        const runId =
          resumed.planned.kind === "resend"
            ? restartSource!
            : yield* awaitContinuation(restartSource!);
        yield* awaitRun(runId, resumed.planned.plan);
      }
      if (queuedRun !== undefined) {
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`command:cursor-dropped-request:resume-queue:${boot}`),
          threadId,
        });
        yield* awaitRun(queuedRun, "finish");
        queuedRun = undefined;
      }
      for (const step of life) {
        const latest = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1);
        if (step.type === "send") yield* dispatch(step);
        else if (step.type === "queue")
          queuedRun = yield* dispatch({
            text: step.text,
            plan: "finish",
            mode: { type: "queue_after_active" },
          });
        else if (step.type === "steer") {
          yield* dispatch({
            text: step.text,
            plan: "hold",
            mode: { type: "steer_active", targetRunId: latest!.id },
          });
          assert.equal(yield* Queue.take(store.steered), step.text);
          yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
        } else if (step.type === "resume")
          yield* dispatch({ text: "", plan: step.plan, resumes: latest!.id });
        else if (step.type === "await-recovery")
          yield* awaitRun(yield* awaitContinuation(restartSource!), "finish");
        else if (step.type === "unreadable") yield* Ref.set(store.unreadable, true);
        else if (step.type === "stop") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`command:cursor-dropped-request:stop:${latest!.id}`),
            threadId,
            runId: latest!.id,
          });
          yield* awaitEvent((event) =>
            event.type === "run.updated" &&
            event.payload.id === latest!.id &&
            event.payload.status === "interrupted"
              ? event.payload.id
              : undefined,
          );
          yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
        } else {
          restartSource = latest!.id;
          // Copied while the turn runs, so nothing the closing runtime writes reaches the next one.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`VACUUM INTO ${databasePath(boot + 1)}`;
        }
      }
    }).pipe(Effect.provide(layerServer(boot, { recoverOnStartup: boot > 0 })), Effect.scoped);
    boot += 1;
    const ending = life.at(-1);
    if (ending?.type === "restart" && ending.planned !== undefined) {
      // A planned shutdown stops the effect worker before it prepares the next start.
      yield* Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown", { plannedRestart: true });
      }).pipe(Effect.provide(layerServer(boot, { runEffectWorker: false })), Effect.scoped);
    }
  }
  return store.views;
});

const FIRST = "First request alpha";
const SECOND = "Second request bravo";
const THIRD = "Third request charlie";
const LAST = "Last request delta";

describe("requests Cursor drops before its first checkpoint", () => {
  it.live.each<{
    readonly name: string;
    readonly steps: ReadonlyArray<Step>;
    readonly expectedSends?: number;
  }>([
    {
      name: "restart",
      steps: [send(FIRST, "finish"), send(SECOND), restart, send(LAST, "finish")],
    },
    {
      name: "restart after its checkpoint",
      steps: [
        send(FIRST, "finish"),
        send(SECOND, "hold-checkpointed"),
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "restart after its checkpoint, unreadable",
      steps: [
        send(FIRST, "finish"),
        send(SECOND, "hold-checkpointed"),
        restart,
        { type: "unreadable" },
        send(LAST, "finish"),
      ],
    },
    {
      name: "Stop",
      steps: [send(FIRST, "finish"), send(SECOND), stop, send(LAST, "finish")],
    },
    {
      name: "Stop, session closed",
      steps: [send(FIRST, "finish"), send(SECOND), stop, restart, send(LAST, "finish")],
    },
    {
      name: "checkpoint, Stop, session closed",
      steps: [
        send(FIRST, "finish"),
        send(SECOND, "hold-checkpointed"),
        stop,
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "Stop, next turn, restart",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        stop,
        send(THIRD),
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "two Stops, session closed",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        stop,
        send(THIRD),
        stop,
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "two restarts",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        restart,
        send(THIRD),
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "restart, Stop, session closed",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        restart,
        send(THIRD),
        stop,
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "Stop, session closed, user resumes",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        stop,
        restart,
        { type: "resume", plan: "finish" },
        send(LAST, "finish"),
      ],
    },
    {
      name: "planned restart",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        { type: "restart", planned: { kind: "continue", plan: "finish" } },
        send(LAST, "finish"),
      ],
      expectedSends: 4,
    },
    {
      name: "steer, restart",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        { type: "steer", text: THIRD },
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "restart with a queued message",
      steps: [
        send(FIRST, "finish"),
        send(SECOND),
        { type: "queue", text: THIRD },
        restart,
        send(LAST, "finish"),
      ],
    },
    {
      name: "unopened, planned restart",
      steps: [
        send(FIRST, "unopened"),
        { type: "restart", planned: { kind: "resend", plan: "hold" } },
        restart,
        // The recovery turn gets to Cursor before the next user request does.
        { type: "await-recovery" },
        send(LAST, "finish"),
      ],
      expectedSends: 3,
    },
  ])("reach the agent once: $name", ({ steps, expectedSends }) =>
    Effect.gen(function* () {
      const views = yield* runSteps(steps);
      if (expectedSends !== undefined) assert.lengthOf(views, expectedSends);
      const occurrences = (view: string, request: string) => view.split(request).length - 1;
      for (const request of steps.flatMap((step) => ("text" in step ? [step.text] : []))) {
        // Resuming a dropped request prompts it again under the record of its stopped run.
        const expected = request === SECOND && steps.some((step) => step.type === "resume") ? 2 : 1;
        assert.equal(occurrences(views.at(-1)!, request), expected, views.at(-1));
        for (const view of views)
          assert.isAtMost(occurrences(view, request), expected, `sent twice in:\n${view}`);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
