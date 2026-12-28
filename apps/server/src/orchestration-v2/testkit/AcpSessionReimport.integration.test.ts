import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("acpRegistry");
const instanceId = ProviderInstanceId.make("acpRegistry");
const modelSelection = { instanceId, model: "default" };
const SESSION_ID = "session-imported-twice";
const original = ThreadId.make("thread:reimport:original");
const forked = ThreadId.make("thread:reimport:forked");
const reimported = ThreadId.make("thread:reimport:reimported");

const layerMockAgent = (environment: Readonly<Record<string, string>>) =>
  ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      let capturePlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void> = () =>
        Effect.void;
      const flavor: AcpAdapterV2Flavor = {
        driver,
        capabilities: AcpProviderCapabilitiesV2,
        registerExtensions: ({ captureProposedPlan }) =>
          Effect.sync(() => {
            capturePlan = captureProposedPlan;
          }),
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            const context = yield* Layer.build(
              AcpSessionRuntime.layer({
                ...runtimeInput,
                authMethodId: "test",
                spawn: {
                  command: process.execPath,
                  args: ["--experimental-strip-types", scriptPath],
                  cwd: runtimeInput.cwd,
                  env: { T3_ACP_SESSION_LIFECYCLE: "1", ...environment },
                },
              }).pipe(
                Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              ),
            );
            const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
              Effect.provide(context),
            );
            return {
              ...runtime,
              prompt: (...args: Parameters<typeof runtime.prompt>) =>
                capturePlan({ planMarkdown: "# Proposed plan" }).pipe(
                  Effect.andThen(runtime.prompt(...args)),
                ),
            };
          }),
      };
      return [
        yield* makeAcpAdapterV2({
          instanceId,
          flavor,
          selfInvocation: yield* resolveSelfInvocation(),
          clientTerminals: {},
        }),
      ];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        TestProviderHost.layer().pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
      ),
    ),
  );

const create = (threadId: ThreadId, imported: boolean) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:reimport"),
      title: "ACP session",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(imported
        ? { importedNativeThread: { ref: { driver, nativeId: SESSION_ID, strength: "strong" } } }
        : {}),
    }),
  );

const send = Effect.fn("send")(function* (threadId: ThreadId, text: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(`message:${threadId}:${text}`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`send:${threadId}:${text}`),
    threadId,
    messageId,
    text,
    attachments: [],
    modelSelection,
    dispatchMode: { type: "start_immediately" },
  });
  yield* orchestrator.streamStoredEvents.pipe(
    Stream.tap(({ event }) =>
      event.type === "runtime-request.updated" &&
      event.threadId === threadId &&
      event.payload.status === "pending"
        ? orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`answer:${event.payload.id}`),
            threadId,
            requestId: event.payload.id,
            answers: { approved: "Yes" },
          })
        : Effect.void,
    ),
    Stream.takeUntil(
      ({ event }) =>
        event.type === "run.updated" &&
        event.payload.userMessageId === messageId &&
        ["completed", "failed"].includes(event.payload.status),
    ),
    Stream.runDrain,
  );
  yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (candidate) => candidate.userMessageId === messageId,
  );
  assert.equal(run?.status, "completed", text);
});

const rollBackToFirstRun = Effect.fn("rollBackToFirstRun")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
  const kept = checkpoints.find(
    (checkpoint) => checkpoint.appRunOrdinal === 1 && checkpoint.status === "ready",
  );
  assert.isDefined(kept, JSON.stringify(checkpoints));
  yield* orchestrator.dispatch({
    type: "checkpoint.rollback",
    restoreFiles: false,
    commandId: CommandId.make(`rollback:${threadId}`),
    threadId,
    scopeId: kept!.scopeId,
    checkpointId: kept!.id,
  });
  yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
});

/** Every stored record the threads that used the session first own, and what the fork shows. */
const readEarlierRecords = Effect.fn("readEarlierRecords")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const rows: Record<string, ReadonlyArray<unknown>> = {};
  for (const table of ["provider_threads", "provider_turns", "nodes", "turn_items", "messages"]) {
    rows[table] = yield* sql`
      SELECT * FROM ${sql(`orchestration_v2_projection_${table}`)}
      WHERE thread_id IN (${original}, ${forked}) ORDER BY rowid
    `;
  }
  const fork = yield* orchestrator.getThreadProjection(forked);
  return { rows, visible: fork.visibleTurnItems.map(({ item }) => item) };
});

/** One server per boot, each on its own copy of the database. */
const makeServers = Effect.fn("makeServers")(function* (
  environment: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-session-reimport-" });
  const cwd = yield* checkpointWorkspace("acp-session-reimport");
  const databasePath = (boot: number) => path.join(directory, `state-${boot}.sqlite`);
  const layerServer = (boot: number) => {
    const databaseLayer = SqlitePersistence.layerFromPath(databasePath(boot)).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Layer.merge(
      ProviderReplayHarness.layerWithRegistry(
        {
          name: "acp-session-reimport",
          runtimePolicyOverride: {
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "dangerFullAccess" },
          },
        },
        layerMockAgent({
          T3_ACP_CREATED_SESSION_ID: boot === 0 ? SESSION_ID : "session-after-rollback",
          ...environment,
        }),
        { databaseLayer, recoverOnStartup: boot > 0 },
      ),
      databaseLayer,
    );
  };
  return { databasePath, layerServer };
});

describe("importing an ACP session again", () => {
  it.live.each([
    { name: "an imported thread's replies and plans", imported: true, questions: false },
    { name: "an imported thread's questions", imported: true, questions: true },
    { name: "a T3 thread's replies and plans", imported: false, questions: false },
  ])("keeps $name in a fork whose source was deleted", ({ imported, questions }) =>
    Effect.gen(function* () {
      const { databasePath, layerServer } = yield* makeServers(
        questions ? { T3_ACP_EMIT_ELICITATION: "1" } : {},
      );

      const earlier = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        yield* create(original, imported);
        yield* send(original, "one");
        yield* orchestrator.dispatch({
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("fork"),
          sourceThreadId: original,
          targetThreadId: forked,
          sourcePoint: { type: "latest_stable" },
          title: "Fork",
        });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete"),
          threadId: original,
        });
        yield* EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());
        const before = yield* readEarlierRecords();
        assert.isTrue(before.visible.some((item) => item.type === "proposed_plan"));
        assert.isTrue(
          before.visible.some(
            (item) => item.type === (questions ? "user_input_request" : "assistant_message"),
          ),
          JSON.stringify(before.visible.map((item) => item.type)),
        );

        yield* create(reimported, true);
        yield* send(reimported, "two");
        assert.deepEqual(yield* readEarlierRecords(), before);
        yield* sql`VACUUM INTO ${databasePath(1)}`;
        return before;
      }).pipe(Effect.provide(layerServer(0)), Effect.scoped);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const restarted = yield* orchestrator.getThreadProjection(reimported);
        yield* send(reimported, "three");
        const resumed = yield* orchestrator.getThreadProjection(reimported);
        assert.deepEqual(
          resumed.providerThreads.map(({ id, nativeThreadRef }) => [id, nativeThreadRef]),
          restarted.providerThreads.map(({ id, nativeThreadRef }) => [id, nativeThreadRef]),
        );
        assert.deepEqual(
          resumed.providerTurns.map((turn) => turn.ordinal),
          [1, 2],
        );
        assert.deepEqual(resumed.providerTurns[0], restarted.providerTurns[0]);

        yield* rollBackToFirstRun(reimported);
        yield* send(reimported, "four");
        const rolledBack = yield* orchestrator.getThreadProjection(reimported);
        assert.deepEqual(
          rolledBack.runs.map((run) => run.status),
          ["completed", "rolled_back", "completed"],
        );
        assert.equal(
          rolledBack.providerThreads.at(-1)?.nativeThreadRef?.nativeId,
          "session-after-rollback",
        );
        assert.lengthOf(new Set(rolledBack.providerTurns.map((turn) => turn.id)), 3);
        assert.deepEqual(rolledBack.providerTurns[0], restarted.providerTurns[0]);
        assert.deepEqual(yield* readEarlierRecords(), earlier);
      }).pipe(Effect.provide(layerServer(1)), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("keeps the replies of a thread that a rollback moved to another session", () =>
    Effect.gen(function* () {
      const { databasePath, layerServer } = yield* makeServers({});
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* create(original, false);
        yield* send(original, "one");
        yield* send(original, "two");
        yield* sql`VACUUM INTO ${databasePath(1)}`;
      }).pipe(Effect.provide(layerServer(0)), Effect.scoped);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* rollBackToFirstRun(original);
        const before = yield* orchestrator.getThreadProjection(original);
        assert.equal(
          before.providerThreads.at(-1)?.nativeThreadRef?.nativeId,
          "session-after-rollback",
        );
        assert.isTrue(
          before.visibleTurnItems.some(({ item }) => item.type === "assistant_message"),
        );
        yield* create(reimported, true);
        yield* send(reimported, "three");
        const after = yield* orchestrator.getThreadProjection(original);
        assert.deepEqual(after.visibleTurnItems, before.visibleTurnItems);
        assert.deepEqual(after.providerTurns, before.providerTurns);
      }).pipe(Effect.provide(layerServer(1)), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
