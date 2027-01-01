import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const callerId = ThreadId.make("thread:caller");
const threadId = ThreadId.make("thread:launched");
const runId = RunId.make("run:launched");
const projectId = ProjectId.make("project:mcp-test");
const linked = EnvironmentId.make("env-linked");

const notice = (environmentId: EnvironmentId | null): LaunchNotices.LaunchNotice => ({
  callerId,
  environmentId,
  threadId,
  projectId,
  runId,
  link: null,
});

const completed = { threadId, runId, status: "completed", timedOut: false } as const;

const layerRegistry = ProviderAdapterRegistry.layerSingle({
  instanceId: liveThreadShell(callerId).providerInstanceId,
  driver: "codex",
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("unused"),
} as unknown as ProviderAdapter.ProviderAdapterV2["Service"]);

/** One database, with the caller in it, that outlives every server started on it. */
const setup = Effect.gen(function* () {
  const database = yield* Layer.build(
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
  );
  const databaseLayer = Layer.succeedContext(database);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "launch-notices" },
    layerRegistry,
    { databaseLayer, runEffectWorker: false },
  );
  const orchestration = yield* Layer.build(
    ThreadManagement.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer))),
      Layer.provideMerge(layerOrchestrator),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const threads = Context.get(orchestration, ThreadManagement.ThreadManagementService);
  const eventSink = Context.get(orchestration, EventSink.EventSinkV2);
  yield* eventSink.write({
    events: [callerId, threadId].map((id) => ({
      id: EventId.make(`seed:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: DateTime.makeUnsafe(0),
      payload: idleThreadProjection(liveThreadShell(id)).thread,
    })),
  });
  return {
    sql: Context.get(database, SqlClient.SqlClient),
    threads,
    eventSink,
    orchestrator: Context.get(orchestration, Orchestrator.OrchestratorV2),
    /** The service as one server run has it, with what the linked machine answers to a wait. */
    server: (
      answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
      overrides: {
        readonly sql?: SqlClient.SqlClient;
        readonly threads?: ThreadManagement.ThreadManagementServiceShape;
      } = {},
    ) =>
      LaunchNotices.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(PeerForwarding.PeerForwarding)({ waitForThread: () => answer }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env-here")),
            }),
            Layer.succeed(ThreadManagement.ThreadManagementService, overrides.threads ?? threads),
            Layer.succeed(
              SqlClient.SqlClient,
              overrides.sql ?? Context.get(database, SqlClient.SqlClient),
            ),
          ),
        ),
        Layer.fresh,
      ),
    woken: eventSink.stream({ afterSequence: 0 }).pipe(
      Stream.filter(({ event }) => event.type === "run.created" && event.threadId === callerId),
      Stream.runHead,
      Effect.andThen(threads.getThreadRecords(callerId, ["messages"])),
      Effect.map(({ messages }) => messages.map(({ text }) => text)),
    ),
  };
});

const pendingRows = (sql: SqlClient.SqlClient) =>
  sql`SELECT caller_thread_id, environment_id, thread_id, run_id FROM launch_notices`;

const observeDelete = (sql: SqlClient.SqlClient, dropped: Deferred.Deferred<void>) =>
  new Proxy(sql, {
    apply: (target, thisArg, args) => {
      const statement: Effect.Effect<unknown> = Reflect.apply(target, thisArg, args);
      return String(args[0]).includes("DELETE FROM launch_notices")
        ? Effect.tap(statement, () => Deferred.succeed(dropped, undefined))
        : statement;
    },
  });

it.effect("recovers a failed insert before a restart interrupts the wait", () =>
  Effect.gen(function* () {
    const { sql, server, woken } = yield* setup;
    const waiting = yield* Deferred.make<void>();
    let insertAttempts = 0;
    yield* Effect.gen(function* () {
      yield* (yield* LaunchNotices.LaunchNotices).watch(notice(linked));
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("2 seconds");
      expect(yield* pendingRows(sql)).toHaveLength(1);
    }).pipe(
      Effect.provide(
        server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)), {
          sql: new Proxy(sql, {
            apply: (target, thisArg, args) =>
              String(args[0]).includes("INSERT INTO launch_notices") && ++insertAttempts === 1
                ? sql`SELECT * FROM missing_notices`
                : Reflect.apply(target, thisArg, args),
          }),
        }),
      ),
    );
    expect(yield* woken.pipe(Effect.provide(server(Effect.succeed(completed))))).toEqual([
      expect.stringContaining("ended: completed"),
    ]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a restart delivers a linked launch's notice after failed reads and an unreachable environment",
  () =>
    Effect.gen(function* () {
      const { sql, threads, server, woken } = yield* setup;
      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch(notice(linked));
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );
      expect(yield* pendingRows(sql), "stopping the server keeps the notice").toEqual([
        { caller_thread_id: callerId, environment_id: linked, thread_id: threadId, run_id: runId },
      ]);

      // Each hidden table comes back after the first failure it causes.
      const pendingReadFailed = yield* Deferred.make<void>();
      const refused = yield* Deferred.make<void>();
      const readsBroken = yield* Deferred.make<void>();
      const dispatchFailed = yield* Deferred.make<void>();
      yield* sql`ALTER TABLE launch_notices RENAME TO hidden_notices`;
      const restarted = server(
        Effect.gen(function* () {
          if (yield* Deferred.succeed(refused, undefined))
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The linked environment did not answer.",
            });
          if (yield* Deferred.succeed(readsBroken, undefined))
            yield* sql`
              ALTER TABLE orchestration_v2_projection_context_transfers RENAME TO hidden_transfers
            `.pipe(Effect.orDie);
          return completed;
        }),
        {
          sql: new Proxy(sql, {
            apply: (target, thisArg, args) =>
              Reflect.apply(target, thisArg, args).pipe(
                Effect.tapError(() =>
                  sql`ALTER TABLE hidden_notices RENAME TO launch_notices`.pipe(
                    Effect.andThen(Deferred.succeed(pendingReadFailed, undefined)),
                  ),
                ),
              ),
          }),
          threads: {
            ...threads,
            dispatch: (command) =>
              threads.dispatch(command).pipe(
                Effect.tapError(() =>
                  sql`
                    ALTER TABLE hidden_transfers
                    RENAME TO orchestration_v2_projection_context_transfers
                  `.pipe(Effect.andThen(Deferred.succeed(dispatchFailed, undefined)), Effect.orDie),
                ),
              ),
          },
        },
      );
      yield* Effect.gen(function* () {
        for (const failed of [pendingReadFailed, refused, dispatchFailed]) {
          yield* Deferred.await(failed);
          yield* TestClock.adjust("2 seconds");
        }
        expect(yield* woken).toEqual([expect.stringContaining("ended: completed")]);
      }).pipe(Effect.provide(restarted));
    }).pipe(Effect.scoped),
);

it.effect("a launch here that ended while the server was down still wakes its caller, once", () =>
  Effect.gen(function* () {
    const { sql, threads, orchestrator, server, eventSink, woken } = yield* setup;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-launched"),
      threadId,
      messageId: MessageId.make("message:start-launched"),
      text: "Long work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const waiting = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      yield* (yield* LaunchNotices.LaunchNotices).watch({ ...notice(null), runId: run.id });
      yield* Deferred.await(waiting);
    }).pipe(
      Effect.provide(
        server(Effect.die("unused"), {
          threads: {
            ...threads,
            waitForThread: () =>
              Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
          },
        }),
      ),
    );

    yield* TestClock.adjust("25 hours");
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:launched-ended"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    const deliveries = yield* Ref.make(0);
    const deliveredAgain = yield* Deferred.make<void>();
    const restarted = server(Effect.die("unused"), {
      threads: {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                Ref.updateAndGet(deliveries, (count) => count + 1).pipe(
                  Effect.flatMap((count) =>
                    count === 2 ? Deferred.succeed(deliveredAgain, undefined) : Effect.void,
                  ),
                ),
              ),
            ),
      },
    });
    yield* Effect.gen(function* () {
      expect(yield* woken).toEqual([expect.stringContaining("ended: completed")]);
      // A retried launch asks for the same notice again.
      yield* (yield* LaunchNotices.LaunchNotices).watch({ ...notice(null), runId: run.id });
      yield* Deferred.await(deliveredAgain);
      expect(yield* woken).toHaveLength(1);
    }).pipe(Effect.provide(restarted));
    expect((yield* pendingRows(sql)).length).toBeLessThanOrEqual(1);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { caller: "is archived", archive: true, answer: Effect.succeed(completed) },
  {
    caller: "lost the link",
    archive: false,
    answer: Effect.fail(
      new OrchestratorMcpFailure({ code: "capability_denied", message: "The link was revoked." }),
    ),
  },
])("drops a stored notice when the caller $caller", ({ archive, answer }) =>
  Effect.gen(function* () {
    const { sql, threads, orchestrator, server } = yield* setup;
    if (archive)
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-caller"),
        threadId: callerId,
      });
    yield* sql`
      INSERT INTO launch_notices VALUES (
        'stored', ${callerId}, ${linked}, ${threadId}, ${projectId}, ${runId}, NULL,
        ${DateTime.formatIso(yield* DateTime.now)}
      )
    `;
    // The row's key comes from its columns, so this stands in for one this build wrote.
    yield* sql`UPDATE launch_notices SET notice_key = ${`${linked}:${threadId}:${runId}`}`;
    const dropped = yield* Deferred.make<void>();
    yield* Deferred.await(dropped).pipe(
      Effect.provide(
        server(answer, {
          sql: observeDelete(sql, dropped),
        }),
      ),
    );
    expect(yield* pendingRows(sql)).toEqual([]);
    expect((yield* threads.getThreadRecords(callerId, ["messages"])).messages).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect.each(["before", "during"] as const)(
  "drops a local notice when its caller is archived %s the wait",
  (when) =>
    Effect.gen(function* () {
      const { sql, threads, orchestrator, server } = yield* setup;
      const archive = orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-caller"),
        threadId: callerId,
      });
      if (when === "before") yield* archive;
      const waiting = yield* Deferred.make<void>();
      const dropped = yield* Deferred.make<void>();
      let waits = 0;
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch(notice(null));
        if (when === "during") {
          yield* Deferred.await(waiting);
          yield* archive;
        }
        yield* Deferred.await(dropped);
      }).pipe(
        Effect.provide(
          server(Effect.die("unused"), {
            threads: {
              ...threads,
              waitForThread: () => {
                waits += 1;
                return when === "during"
                  ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed({ threadId, run: null, timedOut: true });
              },
            },
            sql: observeDelete(sql, dropped),
          }),
        ),
      );
      expect(waits).toBe(when === "before" ? 0 : 1);
      expect(yield* pendingRows(sql)).toEqual([]);
    }).pipe(Effect.scoped),
);

it.effect("keeps a notice that comes due during a move which fails", () =>
  Effect.gen(function* () {
    const { sql, threads, orchestrator, server, woken } = yield* setup;
    const answer = yield* Deferred.make<OrchestratorMcpThreadWaitResult>();
    const refused = yield* Deferred.make<void>();
    const destination = { handoffId: "test-move", environmentId: linked, label: "Box" };
    yield* Effect.gen(function* () {
      yield* (yield* LaunchNotices.LaunchNotices).watch(notice(linked));
      yield* orchestrator.dispatch({
        type: "thread.handoff.update",
        threadId: callerId,
        commandId: CommandId.make("notice-move-start"),
        expected: null,
        handoff: { ...destination, state: "departing", projectId },
      });
      yield* Deferred.succeed(answer, completed);
      yield* Deferred.await(refused);
      yield* TestClock.adjust("1 second");
      expect(yield* pendingRows(sql)).toHaveLength(1);
      yield* orchestrator.dispatch({
        type: "thread.handoff.update",
        threadId: callerId,
        commandId: CommandId.make("notice-move-failed"),
        expected: "departing",
        handoff: { ...destination, state: "failed", lastError: "The move failed." },
      });
      yield* TestClock.adjust("2 seconds");
      expect(yield* woken).toEqual([expect.stringContaining("ended: completed")]);
    }).pipe(
      Effect.provide(
        server(Deferred.await(answer), {
          threads: {
            ...threads,
            dispatch: (command) =>
              threads
                .dispatch(command)
                .pipe(Effect.tapError(() => Deferred.succeed(refused, undefined))),
          },
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("honors a stored notice's future deadline when less than a minute remains", () =>
  Effect.gen(function* () {
    const { sql, threads, server } = yield* setup;
    const expiresAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 1 }));
    yield* sql`
      INSERT INTO launch_notices VALUES (
        ${`here:${threadId}:${runId}`}, ${callerId}, NULL, ${threadId}, ${projectId}, ${runId},
        NULL, ${expiresAt}
      )
    `;
    const waited = yield* Deferred.make<number>();
    expect(
      yield* Deferred.await(waited).pipe(
        Effect.provide(
          server(Effect.die("unused"), {
            threads: {
              ...threads,
              waitForThread: ({ timeoutMs }) =>
                Deferred.succeed(waited, timeoutMs).pipe(Effect.andThen(Effect.never)),
            },
          }),
        ),
      ),
    ).toBe(1_000);
  }).pipe(Effect.scoped),
);
