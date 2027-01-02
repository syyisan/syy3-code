import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";

const layerIsolatedOutbox = Layer.fresh(
  EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);

function makeWorkerLayer(
  workerId: string,
  outbox: EffectOutbox.EffectOutboxV2["Service"],
  execute: EffectWorker.OrchestrationEffectExecutorV2["Service"]["execute"],
) {
  return EffectWorker.layerWithOptions({ workerId }).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({ execute }),
        ),
      ),
    ),
  );
}

it.layer(layerIsolatedOutbox)("effect worker lanes", (it) => {
  it.effect("fails an effect type this build does not know from the housekeeping lane", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        )
        VALUES ('effect:unknown-type', 'command:unknown-type', 'thread:unknown-type',
          'future.effect', '{"type":"future.effect"}', 'pending', ${now}, ${now}, ${now})
      `;
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "unknown-type", lane: "housekeeping" })),
      );
      const [row] = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:unknown-type'
      `;
      assert.equal(row?.status, "failed");
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  const clockSetBackStart = (name: string) => ({
    id: `effect:outbox-clock-set-back:${name}`,
    commandId: CommandId.make(`command:outbox-clock-set-back:${name}`),
    threadId: ThreadId.make(`thread:outbox-clock-set-back:${name}`),
    request: {
      type: "provider-turn.start" as const,
      runId: RunId.make(`run:outbox-clock-set-back:${name}`),
    },
  });

  it.effect("keeps only each effect's own delay when the clock is set back", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-worker";
      const claimedId = outbox
        .claimNext({ workerId })
        .pipe(Effect.map((claimed) => Option.getOrUndefined(claimed)?.id));
      const retried = [clockSetBackStart("retry-a"), clockSetBackStart("retry-b")];
      const due = clockSetBackStart("due");

      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue(retried);
      for (const { id } of retried) {
        assert.equal(yield* claimedId, id);
        yield* outbox.retry({ effectId: id, workerId, error: "failed once", delayMs: 10_250 });
      }
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.equal(yield* claimedId, due.id);
      yield* TestClock.adjust("10249 millis");
      assert.isUndefined(yield* claimedId);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual([yield* claimedId, yield* claimedId], [retried[0]?.id, retried[1]?.id]);
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect("finds waiting effects when the clock was set back before the first claim", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-restart-worker";
      const due = clockSetBackStart("restart");
      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      assert.equal(DateTime.toEpochMillis(Option.getOrThrow(yield* outbox.nextClaimableAt())), 0);
      assert.equal(Option.getOrUndefined(yield* outbox.claimNext({ workerId }))?.id, due.id);
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect.each(["succeed", "fail"] as const)(
    "%s wakes the settled lane and the lanes of its thread's later effects",
    (settle) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const workerId = "settle-wakeup-worker";
        const threadId = ThreadId.make("thread:outbox-settle-wakeup");
        const start = {
          id: "effect:outbox-settle-wakeup:start",
          commandId: CommandId.make("command:outbox-settle-wakeup:start"),
          threadId,
          request: {
            type: "provider-turn.start" as const,
            runId: RunId.make("run:outbox-settle-wakeup"),
          },
        };
        yield* outbox.enqueue([
          start,
          {
            ...start,
            id: "effect:outbox-settle-wakeup:cleanup",
            commandId: CommandId.make("command:outbox-settle-wakeup:cleanup"),
            request: { type: "terminal.cleanup" },
          },
          {
            ...start,
            id: "effect:outbox-settle-wakeup:other-thread",
            commandId: CommandId.make("command:outbox-settle-wakeup:other-thread"),
            threadId: ThreadId.make("thread:outbox-settle-wakeup:other"),
            request: { type: "thread-title.generate", kind: { type: "regenerate" } },
          },
        ]);
        const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId, lane: "turns" }));
        assert.equal(claimed.id, start.id);
        const waits = yield* Effect.forEach(EffectOutbox.EFFECT_LANES, (lane) =>
          outbox.awaitAvailable(lane).pipe(Effect.as(lane), Effect.forkChild),
        );
        yield* Effect.yieldNow;
        if (settle === "succeed") yield* outbox.succeed({ effectId: start.id, workerId });
        else yield* outbox.fail({ effectId: start.id, workerId, error: "broken" });
        yield* Effect.yieldNow;

        assert.deepEqual(
          EffectOutbox.EFFECT_LANES.filter((_, index) => waits[index]!.pollUnsafe() !== undefined),
          ["turns", "housekeeping"],
        );
        const next = yield* outbox.claimNext({ workerId, lane: "housekeeping" });
        assert.equal(Option.getOrUndefined(next)?.request.type, "terminal.cleanup");
      }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect("runs control effects immediately when every turn slot and hard permit is wedged", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const key = "outbox-control-lane-isolation";
      const wedgedThreads = [0, 1].map((index) => ThreadId.make(`thread:${key}:wedged:${index}`));
      const controlThread = ThreadId.make(`thread:${key}:control`);
      const wedgedStarted = yield* Deferred.make<void>();
      const controlStarted = yield* Deferred.make<void>();
      const wedgedCount = yield* Ref.make(0);

      const layerWorker = makeWorkerLayer("control-lane-isolation-worker", outbox, (effect) =>
        effect.request.type === "provider-turn.interrupt"
          ? Deferred.succeed(controlStarted, undefined).pipe(Effect.asVoid)
          : Ref.updateAndGet(wedgedCount, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === wedgedThreads.length
                  ? Deferred.succeed(wedgedStarted, undefined)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never),
            ),
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({
          livenessPollIntervalMs: 10_000_000,
          lanes: {
            turns: { concurrency: 2, hardCap: 2, slotWait: Duration.seconds(30) },
          },
        }).pipe(Effect.forkScoped);
        yield* outbox.enqueue(
          wedgedThreads.map((threadId, index) => ({
            id: `effect:${key}:wedged:${index}`,
            commandId: CommandId.make(`command:${key}:wedged:${index}`),
            threadId,
            request: {
              type: "provider-turn.start" as const,
              runId: RunId.make(`run:${key}:wedged:${index}`),
            },
          })),
        );
        yield* outbox.notifyAvailable(["turns"], wedgedThreads.length);
        yield* Deferred.await(wedgedStarted);

        const interruptId = `effect:${key}:interrupt`;
        yield* outbox.enqueue([
          {
            id: interruptId,
            commandId: CommandId.make(`command:${key}:interrupt`),
            threadId: controlThread,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: ProviderSessionId.make(`provider-session:${key}`),
              providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
              providerTurnId: ProviderTurnId.make(`provider-turn:${key}`),
            },
          },
        ]);
        yield* outbox.notifyAvailable(["control"]);

        yield* Deferred.await(controlStarted);
        yield* outbox.awaitSettled(interruptId);
        assert.equal(Option.getOrThrow(yield* outbox.get(interruptId)).status, "succeeded");
      }).pipe(
        Effect.provide(layerWorker),
        Effect.scoped,
        Effect.ensuring(
          Effect.forEach(
            wedgedThreads,
            (threadId) =>
              outbox.cancelUnsettled({
                threadId,
                effectTypes: ["provider-turn.start"],
                reason: "fixture complete",
              }),
            { discard: true },
          ).pipe(Effect.orDie),
        ),
      );
    }),
  );

  it.effect(
    "preserves per-thread FIFO across lanes and wakes turns immediately when housekeeping settles",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const key = "outbox-cross-lane-wakeup";
        const threadId = ThreadId.make(`thread:${key}`);
        const captureStarted = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const turnStarted = yield* Deferred.make<void>();
        const turnsParked = yield* Deferred.make<void>();
        const parkingOutbox = EffectOutbox.EffectOutboxV2.of({
          ...outbox,
          awaitAvailable: (lane) =>
            (lane === "turns" ? Deferred.succeed(turnsParked, undefined) : Effect.void).pipe(
              Effect.andThen(outbox.awaitAvailable(lane)),
            ),
        });

        const layerWorker = makeWorkerLayer("cross-lane-wakeup-worker", parkingOutbox, (effect) =>
          effect.request.type === "checkpoint.capture"
            ? Deferred.succeed(captureStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCapture)),
              )
            : Deferred.succeed(turnStarted, undefined).pipe(Effect.asVoid),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            livenessPollIntervalMs: 10_000_000,
            lanes: { turns: { concurrency: 1 } },
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(turnsParked);

          const turnEffectId = `effect:${key}:turn`;
          yield* outbox.enqueue([
            {
              id: `effect:${key}:capture`,
              commandId: CommandId.make(`command:${key}:capture`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: RunId.make(`run:${key}:capture`),
                scopeId: CheckpointScopeId.make(`scope:${key}`),
              },
            },
            {
              id: turnEffectId,
              commandId: CommandId.make(`command:${key}:turn`),
              threadId,
              request: {
                type: "provider-turn.start",
                runId: RunId.make(`run:${key}:turn`),
              },
            },
          ]);
          // Only settling the capture can wake the parked turn worker.
          yield* outbox.notifyAvailable(["housekeeping"]);

          yield* Deferred.await(captureStarted);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "pending");

          yield* Deferred.succeed(releaseCapture, undefined);
          yield* Deferred.await(turnStarted);
          yield* outbox.awaitSettled(turnEffectId);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "succeeded");
        }).pipe(Effect.provide(layerWorker), Effect.scoped);
      }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  it.effect(
    "bounds abandoned fibers at the lane hard cap and recovers as soon as a wedged turn is cancelled",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const key = "outbox-hard-cap-recovery";
        const threadIds = [0, 1, 2].map((index) => ThreadId.make(`thread:${key}:${index}`));
        const started = yield* Queue.unbounded<ThreadId>();
        const startedThird = yield* Deferred.make<void>();

        const layerWorker = makeWorkerLayer("hard-cap-recovery-worker", outbox, (effect) =>
          effect.threadId === threadIds[2]
            ? Deferred.succeed(startedThird, undefined).pipe(Effect.asVoid)
            : Queue.offer(started, effect.threadId).pipe(Effect.andThen(Effect.never)),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            livenessPollIntervalMs: 10_000_000,
            lanes: {
              turns: { concurrency: 1, hardCap: 2, slotWait: Duration.seconds(5) },
            },
          }).pipe(Effect.forkScoped);

          yield* outbox.enqueue(
            threadIds.map((threadId, index) => ({
              id: `effect:${key}:${index}`,
              commandId: CommandId.make(`command:${key}:${index}`),
              threadId,
              request: {
                type: "provider-turn.start" as const,
                runId: RunId.make(`run:${key}:${index}`),
              },
            })),
          );
          yield* outbox.notifyAvailable(["turns"], threadIds.length);

          assert.equal(yield* Queue.take(started), threadIds[0]);
          assert.isFalse(yield* Deferred.isDone(startedThird));

          yield* TestClock.adjust(Duration.seconds(5));
          assert.equal(yield* Queue.take(started), threadIds[1]);
          assert.isFalse(yield* Deferred.isDone(startedThird));

          yield* TestClock.adjust(Duration.minutes(10));
          assert.isFalse(yield* Deferred.isDone(startedThird));

          const cancelled = yield* outbox.cancelUnsettled({
            threadId: threadIds[0]!,
            effectTypes: ["provider-turn.start"],
            reason: "user cancelled wedged turn",
          });
          yield* outbox.signalCancellations(cancelled);

          yield* Deferred.await(startedThird);
          yield* outbox.awaitSettled(`effect:${key}:2`);
        }).pipe(
          Effect.provide(layerWorker),
          Effect.scoped,
          Effect.ensuring(
            Effect.forEach(
              threadIds,
              (threadId) =>
                outbox.cancelUnsettled({
                  threadId,
                  effectTypes: ["provider-turn.start"],
                  reason: "fixture complete",
                }),
              { discard: true },
            ).pipe(Effect.orDie),
          ),
        );
      }),
  );

  it.effect("runs a batch of 16 turn starts concurrently without 4-slot wave serialization", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const key = "outbox-swarm-batch";
      const batchSize = 16;
      const threadIds = Array.from({ length: batchSize }, (_, index) =>
        ThreadId.make(`thread:${key}:${index}`),
      );
      const startedCount = yield* Ref.make(0);
      const allStarted = yield* Deferred.make<void>();
      const releaseAll = yield* Deferred.make<void>();

      const layerWorker = makeWorkerLayer("swarm-batch-worker", outbox, () =>
        Ref.updateAndGet(startedCount, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === batchSize ? Deferred.succeed(allStarted, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(releaseAll)),
        ),
      );

      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions().pipe(Effect.forkScoped);
        const effects = threadIds.map((threadId, index) => ({
          id: `effect:${key}:${index}`,
          commandId: CommandId.make(`command:${key}:${index}`),
          threadId,
          request: {
            type: "provider-turn.start" as const,
            runId: RunId.make(`run:${key}:${index}`),
          },
        }));
        yield* outbox.enqueue(effects);
        yield* outbox.notifyAvailable(["turns"], effects.length);

        yield* Deferred.await(allStarted);
        yield* Deferred.succeed(releaseAll, undefined);
        yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id), {
          discard: true,
        });
      }).pipe(Effect.provide(layerWorker), Effect.scoped);
    }),
  );
});
