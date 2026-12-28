import { assert, it } from "@effect/vitest";
import {
  CodexSettings,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexAdapterV2 from "./Adapters/CodexAdapterV2.ts";
import { codexRpcError, makeFakeCodexClient } from "./Adapters/CodexFakeClient.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const layerAdapterTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());
const settings = Schema.decodeSync(CodexSettings)({});
const modelSelection = { instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:codex-stop-leftovers");

it.effect.each([
  { name: "a command it could not end", work: "command", next: "Stop" },
  { name: "a persistent tool whose thread stays loaded", work: "tool", next: "Stop" },
  { name: "a command that then exits by itself", work: "command", next: "exit" },
] as const)("Stop during a Codex reply leaves $name within reach", ({ work, next }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("codex-stop-leftovers");
    let stuck = true;
    let native = { threadId: "", turnId: "" };
    const { client, controller } = yield* makeFakeCodexClient({
      onRequest: (method, params, ctrl, fallback) => {
        if (method === "thread/backgroundTerminals/terminate") {
          return stuck
            ? Effect.fail(codexRpcError(method, -32603, "cannot terminate"))
            : Effect.succeed({ terminated: true });
        }
        if (method === "thread/unsubscribe") {
          const closed = ctrl.emitNotification("thread/closed", {
            threadId: (params as { readonly threadId: string }).threadId,
          });
          return (stuck ? Effect.void : ctrl.schedule(closed)).pipe(
            Effect.as({ status: "unsubscribed" }),
          );
        }
        return fallback();
      },
      onTurnStart: ({ threadId, turnId, controller }) => {
        native = { threadId, turnId };
        return work === "command"
          ? controller.emitCommand({
              threadId,
              turnId,
              id: "leftover",
              command: "vp run dev",
              processId: "4242",
              status: "inProgress",
            })
          : controller.emitItem({
              phase: "started",
              threadId,
              turnId,
              item: {
                type: "dynamicToolCall",
                id: "leftover",
                namespace: "grok",
                tool: "monitor",
                status: "inProgress",
                arguments: { persistent: true, command: "tail -f" },
              },
            });
      },
      onTurnInterrupt: ({ threadId, turnId, controller }) =>
        controller.completeTurn({ threadId, turnId, status: "interrupted" }),
    });
    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      clientFactory: { open: () => Effect.succeed(client) },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("codex-stop-leftovers"),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const until = (predicate: (projection: OrchestrationV2ThreadProjection) => boolean) =>
        sink.stream({ threadId, afterSequence: 0 }).pipe(
          Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
        );
      // Passes every retry and time limit of a Stop that Codex does not answer.
      const drain = Effect.raceFirst(
        worker.drain(),
        Effect.forever(TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow))),
      ).pipe(Effect.andThen(TestClock.adjust("1 minute")), Effect.repeat({ times: 5 }));
      const pendingWork = Effect.map(
        orchestrator.getThreadShell(threadId),
        (shell) => shell?.pendingBackgroundTasks?.map((task) => task.taskId) ?? [],
      );
      const stop = (id: string) =>
        orchestrator.dispatch({ type: "thread.stop", commandId: CommandId.make(id), threadId });
      const moveWorkspace = (id: string) =>
        orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(id),
            threadId,
            worktreePath: `${cwd}-other`,
          })
          .pipe(Effect.result);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:codex-stop-leftovers"),
        title: "Codex stop leftovers",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send"),
        threadId,
        messageId: MessageId.make("message:send"),
        text: "Start the dev server",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* until((projection) =>
        projection.turnItems.some((item) => item.nativeItemRef?.nativeId === "leftover"),
      );

      yield* stop("stop-1");
      yield* drain;
      yield* until(
        (projection) =>
          projection.runs[0]?.status === "interrupted" &&
          (projection.providerThreads[0]?.pendingBackgroundTasks?.length ?? 0) > 0,
      );
      assert.deepEqual(yield* pendingWork, ["leftover"]);
      assert.equal((yield* moveWorkspace("move-refused"))._tag, "Failure");
      if (work === "tool") {
        const request = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
          (item) => item.type === "run_interrupt_request",
        );
        assert.isTrue(
          request?.type === "run_interrupt_request" && request.unresponsiveAt !== undefined,
          "Force stop is offered",
        );
      }

      stuck = false;
      if (next === "Stop") {
        yield* stop("stop-2");
        yield* drain;
      } else {
        yield* controller.emitCommand({
          ...native,
          phase: "completed",
          id: "leftover",
          command: "vp run dev",
          processId: "4242",
          status: "completed",
          exitCode: 0,
        });
      }
      yield* until(
        (projection) => projection.providerThreads[0]?.pendingBackgroundTasks?.length === 0,
      );
      assert.deepEqual(yield* pendingWork, []);
      assert.equal((yield* moveWorkspace("move-accepted"))._tag, "Success");
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "codex-stop-leftovers" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
);
