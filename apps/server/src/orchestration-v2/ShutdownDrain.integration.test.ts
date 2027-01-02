import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ScriptedThread from "./testkit/ScriptedThread.ts";

const threadId = ThreadId.make("thread:shutdown-drain");
const SERVE = TurnItemId.make("serve");
const ANSWER = "The parser is refactored.";

it.effect("stores what was queued and a running command's last output at shutdown", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const t = yield* ScriptedThread.make("shutdown-drain", {
      layer: { runEffectWorker: false, databaseLayer: Layer.succeedContext(database) },
    });
    yield* Effect.gen(function* () {
      yield* t.create(threadId);
      yield* t.run(threadId, "refactor parser");
      const turn = t.started.at(-1)!;
      const now = yield* DateTime.now;
      const item = {
        threadId,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        providerThreadId: turn.providerThread.id,
        providerTurnId: t.providerTurnId(turn),
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      } as const;
      const waiting: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [
        ...Array.from({ length: 200 }, (_, index) => ({
          type: "turn_item.updated" as const,
          driver: t.driver,
          turnItem: {
            ...item,
            id: TurnItemId.make(`command-${index}`),
            ordinal: index + 1,
            type: "command_execution" as const,
            input: `echo ${index}`,
          },
        })),
        {
          type: "turn_item.updated",
          driver: t.driver,
          turnItem: {
            ...item,
            id: SERVE,
            ordinal: 202,
            type: "command_execution",
            status: "running",
            completedAt: null,
            input: "serve",
            output: "starting\n",
          },
        },
        {
          type: "command_output.delta",
          driver: t.driver,
          threadId,
          itemId: SERVE,
          chunk: "starting\nready\n",
          replace: true,
        },
        {
          type: "turn_item.updated",
          driver: t.driver,
          turnItem: {
            ...item,
            id: TurnItemId.make("answer"),
            ordinal: 201,
            type: "assistant_message",
            messageId: MessageId.make("answer"),
            text: ANSWER,
            streaming: false,
          },
        },
      ];

      const sql = Context.get(database, SqlClient.SqlClient);
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const lock = yield* sql
        .withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(locked);
      const passTurns = Effect.repeat(Effect.yieldNow, { times: 1_000 });
      yield* t.emit(...waiting);
      yield* t.offerEnd(turn, "completed");
      yield* passTurns;
      const shutdown = yield* sessions.shutdown.pipe(Effect.forkScoped);
      yield* passTurns;
      const closedWhileLocked = t.closedSessions.length;
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(lock);
      yield* Fiber.join(shutdown);
      assert.equal(closedWhileLocked, 1, "closing the session does not wait for the database");
      const stored = (yield* t.projection(threadId)).turnItems.find(({ id }) => id === SERVE);
      assert.deepInclude(stored, { status: "running", output: "starting\nready\n" });
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.reconcile("shutdown");
      yield* recovery.reconcile("startup");
      yield* t.drain;

      const { runs, turnItems } = yield* t.projection(threadId);
      assert.include(
        turnItems.map((stored) => (stored.type === "assistant_message" ? stored.text : "")),
        ANSWER,
      );
      assert.deepEqual(
        runs.map((run) => run.status),
        ["completed"],
      );
      assert.lengthOf(t.started, 1, "the finished turn is not sent again");
    }).pipe(Effect.provide(t.layer));
  }),
);
