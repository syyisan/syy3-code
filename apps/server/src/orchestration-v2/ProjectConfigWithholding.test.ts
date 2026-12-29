import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2LinkOrigin,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const adapter = (
  driver: string,
  withholdsProjectConfig: ProviderAdapter.ProviderAdapterV2["Service"]["withholdsProjectConfig"],
) =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    withholdsProjectConfig,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "project-config-withholding" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapter("codex", true),
      adapter("grok", "unknown"),
      adapter("kiro", false),
      adapter("opencode", Effect.succeed(false)),
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const limited = { sessionId: "laptop", label: "Laptop", access: "auto" } as const;
const selection = (driver: string) => ({
  instanceId: ProviderInstanceId.make(driver),
  model: "test-model",
});

const create = (id: string, driver: string, linkOrigin?: OrchestrationV2LinkOrigin) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("project:withholding"),
      title: id,
      modelSelection: selection(driver),
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
      ...(linkOrigin === undefined ? {} : { linkOrigin }),
    }),
  );

const message = (id: string, name: string, driver?: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}:${name}`),
  threadId: ThreadId.make(id),
  messageId: MessageId.make(`message:${id}:${name}`),
  text: name,
  attachments: [],
  ...(driver === undefined ? {} : { modelSelection: selection(driver) }),
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const refusedTag = "ProviderLoadsProjectConfigError";

it.layer(layerTest)("a limited link's thread on a provider that loads project config", (it) => {
  it.effect("cannot be created, while other origins and providers can", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const driver of ["kiro", "opencode", "grok"]) {
        const refused = yield* create(`limited-${driver}`, driver, limited).pipe(Effect.flip);
        assert.equal(refused._tag, refusedTag);
        assert.include(refused.message, "Switch to another provider");
        assert.isNull(yield* projections.getThreadShell(ThreadId.make(`limited-${driver}`)));
        yield* create(`own-${driver}`, driver);
        yield* create(`full-${driver}`, driver, { ...limited, access: "full-access" });
        yield* create(`adopted-${driver}`, driver, { ...limited, adopted: true });
      }
      yield* create("limited-codex", "codex", limited);
    }),
  );

  it.effect("cannot be reached by a switch, a message's own model or a queued message", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("switching");
      yield* create(threadId, "codex", limited);
      const change = {
        commandId: CommandId.make("switch"),
        threadId,
        modelSelection: selection("kiro"),
      };
      for (const type of ["thread.model-selection.set", "provider.switch"] as const) {
        const refused = yield* orchestrator.dispatch({ ...change, type }).pipe(Effect.flip);
        assert.equal(refused._tag, refusedTag);
      }
      const sent = yield* orchestrator
        .dispatch(message(threadId, "first", "kiro"))
        .pipe(Effect.flip);
      assert.equal(sent._tag, refusedTag);
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The refusal records nothing, so the same command goes through on another provider.
      yield* orchestrator.dispatch(message(threadId, "first"));
      const queued = yield* orchestrator
        .dispatch({
          ...message(threadId, "second", "opencode"),
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(Effect.flip);
      assert.equal(queued._tag, refusedTag);

      yield* orchestrator.dispatch({
        ...message(threadId, "third"),
        dispatchMode: { type: "queue_after_active" },
      });
      const waiting = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.status === "queued",
      )!;
      const edit = (name: string, driver?: string) =>
        orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`edit:${name}`),
          threadId,
          runId: waiting.id,
          text: name,
          ...(driver === undefined ? {} : { modelSelection: selection(driver) }),
        });
      assert.equal((yield* edit("refused", "kiro").pipe(Effect.flip))._tag, refusedTag);
      yield* edit("reworded");
      const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.lengthOf(runs, 2);
      assert.isTrue(runs.every((run) => run.modelSelection.instanceId === "codex"));
      assert.equal(thread.modelSelection.instanceId, "codex");
    }),
  );

  it.effect("cannot be started as a child, and the user's own thread can switch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const delegate = Effect.fnUntraced(function* (parent: string) {
        const parentThreadId = ThreadId.make(parent);
        yield* orchestrator.dispatch(message(parent, "parent"));
        const { runs } = yield* orchestrator.getThreadRecords(parentThreadId, ["runs"]);
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`running:${parent}`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: runs[0]!.id,
              providerInstanceId: runs[0]!.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...runs[0]!, status: "running" },
            },
          ],
        });
        return yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate:${parent}`),
          parentThreadId,
          parentRunId: runs[0]!.id,
          parentNodeId: runs[0]!.rootNodeId ?? NodeId.make("root"),
          task: "Look around",
          modelSelection: selection("kiro"),
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
      });
      yield* create("limited-parent", "codex", limited);
      assert.equal((yield* delegate("limited-parent").pipe(Effect.flip))._tag, refusedTag);
      yield* create("own-parent", "codex");
      yield* delegate("own-parent");

      yield* create("own-switch", "codex");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("own-switch:set"),
        threadId: ThreadId.make("own-switch"),
        modelSelection: selection("kiro"),
      });
    }),
  );
});
