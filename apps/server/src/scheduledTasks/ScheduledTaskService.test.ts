import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ProjectId,
  ProviderInstanceId,
  reportedScheduledRunStatus,
  RunId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SecretRef,
  ServerSettingsError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerActivation } from "../serverActivation.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      {
        id: "future-expanded-year",
        next: "+010000-01-01T00:00:00.000Z",
        enabled: 1,
        status: "never",
        scheduleJson: '{"type":"interval","everyMs":251613345600000}',
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
        { id: "on-without-next", next: null, status: "failed" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                ServerSettings.layerTest(),
                ManagedPolicy.layerTest(),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      Effect.andThen((n) =>
                        n === 4
                          ? Deferred.succeed(lastDispatched, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseLast)),
                            )
                          : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 10);
      assert.isNotNull(byId.get("on-without-next")?.next_run_at);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedRun = (
  accepted: boolean,
  schedule: "once" | "interval" = "once",
  savedNext?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: savedNext ?? runAt,
        enabled: 1,
        status: "running",
        scheduleJson:
          schedule === "once"
            ? `{"type":"once","runAt":"${runAt}"}`
            : '{"type":"interval","everyMs":3600000}',
      },
      runAt,
    );
    // The fork's markRunning names the send before it goes out.
    const fireKey = `once-interrupted:${Date.parse(startedAt)}:scheduled`;
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAt}, pending_outcome_thread_id = ${`scheduled-task:${fireKey}`},
          pending_outcome_message_id = ${`scheduled-task-message:${fireKey}`}
      WHERE task_id = 'once-interrupted'
    `;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:once"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              // The interrupted send never reached a thread.
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null as never),
              }),
              ServerSettings.layerTest(),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect(
  "a restart checks a bound thread for the saved send without reading its run history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const startedAt = "2026-09-09T12:00:01.000Z";
      const messageId = `scheduled-task-message:bound-interrupted:${Date.parse(startedAt)}:scheduled`;
      yield* insertRow(
        sql,
        {
          id: "bound-interrupted",
          next: "2026-09-09T13:00:01.000Z",
          enabled: 1,
          status: "running",
          scheduleJson: '{"type":"interval","everyMs":3600000}',
        },
        startedAt,
      );
      yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAt}, pending_outcome_thread_id = 'thread:bound',
          pending_outcome_message_id = ${messageId}
      WHERE task_id = 'bound-interrupted'
    `;
      yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
      const filters = yield* Ref.make<ReadonlyArray<unknown>>([]);
      yield* Effect.scoped(
        Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(threadShell(projectId)),
                // The thread took the message; its run is found through the message.
                getProjectThreadRecords: (_thread, _fields, filter) =>
                  Ref.update(filters, (all) => [...all, filter]).pipe(
                    Effect.as({
                      runs: [],
                      messages: [{ id: messageId, runId: null }],
                      turnItems: [],
                    } as never),
                  ),
              }),
              ServerSettings.layerTest(),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        ),
      );
      const [row] = yield* sql<{ last_run_status: string }>`
      SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'bound-interrupted'
    `;
      assert.equal(row?.last_run_status, "succeeded");
      // One run at most is read, never the whole history.
      assert.deepEqual((yield* Ref.get(filters))[0], {
        messageIds: [messageId],
        scheduledRunMessageId: messageId,
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect(
  "treats a next_run_at corrupted before the dispatch re-read as not due instead of defecting the poll",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      for (const row of [
        { id: "run-a", next: now, status: "never" },
        { id: "run-b-victim", next: now, status: "never" },
        { id: "run-c", next: now, status: "never" },
        { id: "run-d", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                ServerSettings.layerTest(),
                ManagedPolicy.layerTest(),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      Effect.andThen((n) =>
                        n === 1
                          ? sql`UPDATE scheduled_tasks
                                SET next_run_at = ''
                                WHERE task_id = 'run-b-victim'`.pipe(Effect.asVoid, Effect.orDie)
                          : n === 3
                            ? Deferred.succeed(lastDispatched, undefined).pipe(
                                Effect.andThen(Deferred.await(releaseLast)),
                              )
                            : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          assert.equal(yield* Ref.get(dispatched), 3);
          const rows = yield* sql<{
            task_id: string;
            last_run_status: string;
            next_run_at: string | null;
            run_count: number;
          }>`SELECT task_id, last_run_status, next_run_at, run_count
             FROM scheduled_tasks ORDER BY task_id`;
          const byId = new Map(rows.map((row) => [row.task_id, row]));
          const victim = byId.get("run-b-victim");
          assert.equal(victim?.last_run_status, "never");
          assert.equal(victim?.run_count, 0);
          assert.equal(victim?.next_run_at, "");
          for (const id of ["run-a", "run-c"]) {
            const row = byId.get(id);
            assert.equal(row?.last_run_status, "failed");
            assert.equal(row?.run_count, 1);
          }
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an interval run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false, "interval");
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a restart does not resend an interval run with an accepted receipt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true, "interval");
    assert.deepEqual(launches, []);
    assert.isNotNull(row?.next_run_at);

    // Editing the interval while dispatch is in flight saves a new, future slot.
    const saved = "2026-09-09T13:00:30.000Z";
    const edited = yield* restartAfterInterruptedRun(true, "interval", saved);
    assert.deepEqual(edited.launches, []);
    assert.equal(edited.row?.next_run_at, saved);
  }),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
  readonly restartBeforeSlot?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt = options.slotAlreadyCompleted ? at(9, 2, 9) : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.slotAlreadyCompleted ? nextSlotIso : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      slotIso,
    );
    // The fork's markRunning names the send before it goes out.
    const fireKey = `fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:${
      options.slotAlreadyCompleted ? "manual" : "scheduled"
    }`;
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount},
          pending_outcome_thread_id = ${`scheduled-task:${fireKey}`},
          pending_outcome_message_id = ${`scheduled-task-message:${fireKey}`}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(
      options.restartBeforeSlot
        ? DateTime.toEpochMillis(slot) - 2_000
        : DateTime.toEpochMillis(startedAt) + 60_000,
    );
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ServerSettings.layerTest(),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:fixed"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              // The interrupted send never reached a thread.
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a restart after the clock stepped back before the slot still sends an unsent run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      restartBeforeSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch is sent again without re-firing the completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

const dailyAt = (hour: number, minute: number, day: number, second = 0) =>
  DateTime.makeZonedUnsafe(
    { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
    { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
  );
const isoOf = (value: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(value));

// A daily 09:00 task a restart found mid-run. `accepted` makes its thread hold the sent message.
const restartWithRunningDailyTask = (options: {
  readonly storedNext: DateTime.DateTime;
  readonly startedAt: DateTime.DateTime;
  readonly restartedAt: DateTime.DateTime;
  readonly accepted: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const messageId = "scheduled-task-message:previous";
    yield* insertRow(
      sql,
      {
        id: "daily-running",
        next: isoOf(options.storedNext),
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      isoOf(options.startedAt),
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${isoOf(options.startedAt)}, thread_mode = 'new_thread',
          pending_outcome_thread_id = ${options.accepted ? "thread:previous" : null},
          pending_outcome_message_id = ${options.accepted ? messageId : null}
      WHERE task_id = 'daily-running'
    `;
    yield* TestClock.setTime(DateTime.toEpochMillis(options.restartedAt));
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ServerSettings.layerTest(),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({ threadId: ThreadId.make("thread:next"), resumed: false } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(threadShell(projectId)),
                getProjectThreadRecords: () =>
                  Effect.succeed({
                    runs: options.accepted
                      ? [
                          {
                            id: "run:previous",
                            status: "completed",
                            rootNodeId: "node:root",
                            userMessageId: messageId,
                          },
                        ]
                      : [],
                    messages: [],
                    turnItems: [],
                  } as never),
                getThreadEventSequence: () => Effect.succeed(0),
                streamStoredEventsFrom: () => Stream.never,
                waitForThread: (input) =>
                  Effect.succeed({
                    threadId: input.threadId,
                    run: { id: "run:previous", status: "completed", rootNodeId: "node:root" },
                    timedOut: false,
                  } as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );
    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'daily-running'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a send accepted before a restart is not sent again, but a slot after it still runs",
  () =>
    Effect.gen(function* () {
      // Yesterday's send was accepted just before the stop; today's slot came and is within grace.
      const { launches, row } = yield* restartWithRunningDailyTask({
        storedNext: dailyAt(9, 0, 8),
        startedAt: dailyAt(9, 0, 8, 1),
        restartedAt: dailyAt(9, 5, 9),
        accepted: true,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.next_run_at, isoOf(dailyAt(9, 0, 10)));
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("a restart keeps a later time a re-enable saved during the run", () =>
  Effect.gen(function* () {
    // Running since before today's slot and re-enabled after it, which saved tomorrow's time.
    const { launches, row } = yield* restartWithRunningDailyTask({
      storedNext: dailyAt(9, 0, 10),
      startedAt: dailyAt(8, 0, 9),
      restartedAt: dailyAt(9, 2, 9),
      accepted: false,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, isoOf(dailyAt(9, 0, 10)));
  }),
);

// An enabled task sends an unaccepted postponed run itself and keeps the claim, so the thread does
// not resume it as well; a paused one gives it back. `sends` counts every send of the prompt.
const postponedSendCases = [
  { name: "never landed", landed: false, edit: "none", once: false, consumed: 1, sends: 2 },
  // A steer after the send replaced the run's userMessageId; the message itself stays, and the
  // outcome watch follows the run that message reached.
  { name: "landed, then steered", landed: true, edit: "none", once: false, consumed: 1, sends: 1 },
  {
    name: "edited during the run",
    landed: false,
    edit: "upsert",
    once: false,
    consumed: 1,
    sends: 2,
  },
  { name: "paused and resumed", landed: false, edit: "toggle", once: false, consumed: 1, sends: 2 },
  { name: "paused", landed: false, edit: "pause", once: false, consumed: 0, sends: 1 },
  {
    name: "never landed, one-time task",
    landed: false,
    edit: "none",
    once: true,
    consumed: 1,
    sends: 2,
  },
] as const;
it.effect.each(postponedSendCases)(
  "a restart sends an unaccepted postponed run from the task, or gives it back when paused (send: $name)",
  ({ landed, edit, once, consumed, sends: expectedSends }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const dispatching = yield* Deferred.make<void>();
      const sent = yield* Ref.make<string | null>(null);
      const sends = yield* Ref.make(0);
      const makeLayer = () =>
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                // The first process stops before it hears back from the send.
                sendToThread: (input) =>
                  Ref.set(sent, input.messageId).pipe(
                    Effect.andThen(Ref.update(sends, (n) => n + 1)),
                    Effect.andThen(Deferred.succeed(dispatching, undefined)),
                    Effect.andThen(Effect.never),
                  ),
                getThreadRecords: () =>
                  Effect.succeed({ runs: [], providerThreads: [], messages: [] } as never),
                getThreadShell: () => Effect.succeed(threadShell(projectId)),
                getProjectThreadRecords: (_thread, _fields, options) =>
                  Effect.gen(function* () {
                    const messageId = yield* Ref.get(sent);
                    return {
                      runs:
                        // The postponed run the task consumed is still in its thread.
                        options?.runIds?.includes("run:limited" as never)
                          ? [{ id: "run:limited", status: "failed", rootNodeId: "node:root" }]
                          : landed && messageId !== null && !options?.scheduledRunMessageId
                            ? [
                                {
                                  id: "run:steered",
                                  status: "failed",
                                  rootNodeId: "node:root",
                                  userMessageId: "message:steer",
                                },
                              ]
                            : [],
                      messages:
                        landed && messageId !== null
                          ? [{ id: messageId, runId: "run:steered" }]
                          : [],
                      turnItems: [],
                    } as never;
                  }),
                getThreadEventSequence: () => Effect.succeed(0),
                awaitActiveSteerDelivery: () => Effect.void,
                streamStoredEventsFrom: () => Stream.never,
                waitForThread: (input) =>
                  Effect.succeed({
                    threadId: input.threadId,
                    run: { id: "run:steered", status: "failed", rootNodeId: "node:root" },
                    timedOut: false,
                  } as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
      const id = ScheduledTaskId.make("task:postponed-send");
      const consumedCount = sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM scheduled_task_consumed_usage_limits
        WHERE thread_id = 'thread:limited' AND run_id = 'run:limited'
      `.pipe(Effect.map(([row]) => row?.count));
      const killedProcess = yield* Scope.make();
      const first = yield* Layer.buildWithScope(makeLayer(), killedProcess);
      const crashed = Context.get(first, ScheduledTaskService.ScheduledTaskService);
      const input = {
        id,
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: once
          ? ({ type: "once", runAt: "2026-11-01T07:30:00.000Z" } as const)
          : ({ type: "interval", everyMs: 3_600_000 } as const),
        projectId,
        threadId: ThreadId.make("thread:limited"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* crashed.upsert(input);
      // The task is waiting out a usage limit that stopped a run of the thread.
      yield* sql`
        UPDATE scheduled_tasks
        SET usage_limit_message = 'Usage limit reached', usage_limit_attempts = 1,
            usage_limit_thread_id = 'thread:limited', usage_limit_run_id = 'run:limited',
            next_run_at = '2026-11-01T08:00:00.000Z'
        WHERE task_id = ${id}
      `;
      yield* TestClock.setTime(Date.parse("2026-11-01T08:01:00.000Z"));
      yield* TestClock.adjust("6 seconds");
      yield* Deferred.await(dispatching);
      assert.equal(yield* consumedCount, 1);
      if (edit === "upsert") {
        yield* crashed.upsert({ ...input, schedule: { type: "interval", everyMs: 7_200_000 } });
      } else if (edit === "toggle") {
        yield* crashed.setEnabled({ id, enabled: false });
        yield* crashed.setEnabled({ id, enabled: true });
      } else if (edit === "pause") {
        yield* crashed.setEnabled({ id, enabled: false });
      }

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("1 second");
        assert.equal(yield* consumedCount, consumed);
        assert.equal(yield* Ref.get(sends), expectedSends);
        const [row] = yield* sql<{ readonly status: string; readonly claim: string | null }>`
          SELECT last_run_status AS status, usage_limit_thread_id AS claim
          FROM scheduled_tasks WHERE task_id = ${id}
        `;
        // A resent prompt is still on its way (the mock never answers), so the task keeps its claim.
        assert.equal(row?.status, expectedSends > 1 ? "running" : "failed");
        assert.equal(row?.claim, expectedSends > 1 ? "thread:limited" : null);
      }).pipe(Effect.provide(makeLayer()));
      yield* Scope.close(killedProcess, Exit.void);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// A run a restart found before its send was accepted: the saved occurrence goes out again once,
// with the same ids, and keeps the next run saved before the send, however often the server stops.
// A postponed retry keeps its claim on the thread's run while it is pending; a paused task drops
// the occurrence and gives the claim back. `sends` counts the sends of every process.
const utc = (time: string) => `2026-11-01T${time}:00.000Z`;
const slotTime = (hour: number, minute: number, second = 0, day = 9) =>
  isoOf(dailyAt(hour, minute, day, second));
const onceAt = (time: string) => `{"type":"once","runAt":"${utc(time)}"}`;
const everyHour = '{"type":"interval","everyMs":3600000}';
const everyFiveMinutes = '{"type":"interval","everyMs":300000}';
const dailyNine = '{"type":"fixed_time","timeOfDay":"09:00"}';
const interruptedRunCases = [
  {
    name: "scheduled one-time run",
    origin: "scheduled",
    schedule: onceAt("08:00"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: null,
  },
  {
    name: "scheduled interval run",
    origin: "scheduled",
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "scheduled fixed-time run, back within the grace period",
    origin: "scheduled",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 0, 30),
    restartedAt: slotTime(9, 2),
    sends: 1,
    nextAfter: slotTime(9, 0, 0, 10),
  },
  {
    // Missed, as a slot the server was down for: not sent late.
    name: "scheduled fixed-time run, back after the grace period",
    origin: "scheduled",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 0, 30),
    restartedAt: slotTime(12, 0),
    sends: 0,
    nextAfter: slotTime(9, 0, 0, 10),
    status: "failed",
    missed: true,
  },
  {
    name: "scheduled fixed-time run, back the next day after its slot",
    origin: "scheduled",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 0, 30),
    restartedAt: slotTime(12, 0, 0, 10),
    sends: 0,
    nextAfter: slotTime(9, 0, 0, 11),
    status: "failed",
    missed: true,
  },
  {
    // Yesterday's slot is missed, but today's is still on time and goes out as its own occurrence.
    name: "scheduled fixed-time run, back the next day within its slot's grace period",
    origin: "scheduled",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 0, 30),
    restartedAt: slotTime(9, 2, 0, 10),
    sends: 1,
    newOccurrence: true,
    nextAfter: slotTime(9, 0, 0, 11),
  },
  {
    // The saved next run passed during the downtime; the resend stands in for it.
    name: "scheduled interval run, back after its saved next run",
    origin: "scheduled",
    schedule: everyFiveMinutes,
    next: utc("08:05"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:10"),
    sends: 1,
    nextAfter: utc("08:15"),
  },
  {
    name: "scheduled fixed-time run, clock stepped back before the slot",
    origin: "scheduled",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 0, 2),
    restartedAt: isoOf(DateTime.subtract(dailyAt(9, 0, 9), { seconds: 10 })),
    sends: 1,
    nextAfter: slotTime(9, 0, 0, 10),
  },
  {
    name: "scheduled interval run from before the next run was saved",
    origin: "scheduled",
    schedule: everyHour,
    // An older version left the due time it ran.
    next: utc("08:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "postponed interval run whose command was accepted",
    origin: "postponed",
    limitedThread: "alive",
    receipt: true,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 0,
    nextAfter: utc("09:00"),
    status: "failed",
  },
  {
    name: "scheduled interval run whose command was accepted",
    origin: "scheduled",
    receipt: true,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 0,
    nextAfter: utc("09:00"),
    status: "failed",
  },
  {
    // The run started, so its gate had passed: the resend does not check it again.
    name: "scheduled interval run of a task with a gate script",
    origin: "scheduled",
    gated: true,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "manual interval run of a task with a gate script",
    origin: "manual",
    gated: true,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "scheduled interval run of a paused task",
    origin: "scheduled",
    paused: true,
    schedule: everyHour,
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 0,
    nextAfter: null,
    status: "failed",
  },
  {
    name: "manual run of a finished one-time task",
    origin: "manual",
    schedule: onceAt("07:30"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: null,
  },
  {
    name: "manual run of a one-time task before its time",
    origin: "manual",
    schedule: onceAt("12:00"),
    next: utc("12:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("12:00"),
  },
  {
    // Before the run the next one was 08:05; the manual run at 08:00 saved 09:00, as an accepted
    // manual run does, and a restart at 08:01 does not count it from 08:01.
    name: "manual interval run",
    origin: "manual",
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "manual fixed-time run after the slot fired",
    origin: "manual",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 1),
    restartedAt: slotTime(9, 2),
    sends: 1,
    nextAfter: slotTime(9, 0, 0, 10),
  },
  {
    name: "manual fixed-time run, back the next day after the slot",
    origin: "manual",
    schedule: dailyNine,
    next: slotTime(9, 0, 0, 10),
    startedAt: slotTime(9, 1),
    restartedAt: slotTime(12, 0, 0, 10),
    sends: 1,
    nextAfter: slotTime(9, 0, 0, 11),
  },
  {
    name: "manual fixed-time run before the slot",
    origin: "manual",
    schedule: dailyNine,
    next: slotTime(9, 0),
    startedAt: slotTime(8, 0),
    restartedAt: slotTime(8, 1),
    sends: 1,
    nextAfter: slotTime(9, 0),
  },
  {
    name: "postponed one-time run, thread alive",
    origin: "postponed",
    limitedThread: "alive",
    schedule: onceAt("07:30"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: null,
  },
  {
    name: "postponed one-time run, thread gone",
    origin: "postponed",
    limitedThread: "gone",
    schedule: onceAt("07:30"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: null,
  },
  {
    name: "postponed one-time run of a manual run before its time",
    origin: "postponed",
    limitedThread: "alive",
    schedule: onceAt("12:00"),
    next: utc("12:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("12:00"),
  },
  {
    name: "postponed interval run, thread alive",
    origin: "postponed",
    limitedThread: "alive",
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "postponed interval run, thread gone",
    origin: "postponed",
    limitedThread: "gone",
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
  },
  {
    name: "postponed fixed-time run, thread alive",
    origin: "postponed",
    limitedThread: "alive",
    schedule: dailyNine,
    next: slotTime(9, 0),
    startedAt: slotTime(8, 30),
    restartedAt: slotTime(8, 31),
    sends: 1,
    nextAfter: slotTime(9, 0),
  },
  {
    name: "postponed fixed-time run, thread gone",
    origin: "postponed",
    limitedThread: "gone",
    schedule: dailyNine,
    next: slotTime(9, 0),
    startedAt: slotTime(8, 30),
    restartedAt: slotTime(8, 31),
    sends: 1,
    nextAfter: slotTime(9, 0),
  },
  {
    // Back within the grace period of the saved slot: one send, not the resend and the slot.
    name: "postponed fixed-time run, back after its saved slot",
    origin: "postponed",
    limitedThread: "alive",
    schedule: dailyNine,
    next: slotTime(9, 0),
    startedAt: slotTime(8, 30),
    restartedAt: slotTime(9, 2),
    sends: 1,
    nextAfter: slotTime(9, 0, 0, 10),
  },
  {
    name: "postponed interval run, stopped again during the resend",
    origin: "postponed",
    limitedThread: "alive",
    crashes: 2,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 2,
    nextAfter: utc("09:00"),
  },
  {
    name: "scheduled one-time run, stopped again during the resend",
    origin: "scheduled",
    crashes: 2,
    schedule: onceAt("08:00"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 2,
    nextAfter: null,
  },
  {
    name: "postponed interval run whose resend is refused",
    origin: "postponed",
    limitedThread: "alive",
    refused: true,
    schedule: everyHour,
    next: utc("09:00"),
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 1,
    nextAfter: utc("09:00"),
    status: "failed",
    held: false,
  },
  {
    name: "postponed one-time run of a paused task",
    origin: "postponed",
    limitedThread: "alive",
    paused: true,
    schedule: onceAt("07:30"),
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 0,
    nextAfter: null,
    status: "failed",
    held: false,
  },
  {
    name: "postponed interval run of a paused task",
    origin: "postponed",
    limitedThread: "alive",
    paused: true,
    schedule: everyHour,
    next: null,
    startedAt: utc("08:00"),
    restartedAt: utc("08:01"),
    sends: 0,
    nextAfter: null,
    status: "failed",
    held: false,
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly origin: "scheduled" | "manual" | "postponed";
  readonly limitedThread?: "alive" | "gone";
  readonly paused?: true;
  /** Has a gate script, which this server has no way to run. */
  readonly gated?: true;
  readonly receipt?: true;
  readonly refused?: true;
  /** Stops of the server, counting the first; each later one stops during the resend. */
  readonly crashes?: number;
  readonly schedule: string;
  /** next_run_at while running: the next run markRunning saved. */
  readonly next: string | null;
  readonly startedAt: string;
  readonly restartedAt: string;
  readonly sends: number;
  readonly nextAfter: string | null;
  readonly status?: "failed";
  /** Whether the task still holds the postponed run, so the thread does not resume it. */
  readonly held?: false;
  /** Recorded as a missed slot, not an interrupted run. */
  readonly missed?: true;
  /** The sends are a later slot's own occurrence, not the saved one. */
  readonly newOccurrence?: true;
}>;
it.effect.each(interruptedRunCases)("a restart after an unaccepted run: $name", (testCase) =>
  Effect.gen(function* () {
    const { origin, limitedThread, paused, schedule, next, startedAt, restartedAt } = testCase;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const postponed = origin === "postponed";
    const fireKey = `interrupted:${Date.parse(startedAt)}:${origin === "manual" ? "manual" : "scheduled"}`;
    yield* insertRow(
      sql,
      {
        id: "interrupted",
        next,
        enabled: paused === true ? 0 : 1,
        status: "running",
        scheduleJson: schedule,
      },
      startedAt,
    );
    // What markRunning saved before the send.
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAt}, thread_mode = 'new_thread',
          pending_outcome_thread_id = ${`scheduled-task:${fireKey}`},
          pending_outcome_message_id = ${`scheduled-task-message:${fireKey}`},
          usage_limit_attempts = ${postponed ? 1 : 0},
          usage_limit_thread_id = ${postponed ? "thread:limited" : null},
          usage_limit_run_id = ${postponed ? "run:limited" : null},
          gate_script = ${testCase.gated === true ? "exit 0" : null}
      WHERE task_id = 'interrupted'
    `;
    if (postponed) {
      yield* sql`
        INSERT INTO scheduled_task_consumed_usage_limits (thread_id, run_id)
        VALUES ('thread:limited', 'run:limited')
      `;
    }
    if (testCase.receipt === true) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:${fireKey}`}, 'thread', 'thread:next', 'thread.launch',
          ${startedAt}, 1, 'accepted', NULL)
      `;
    }
    yield* TestClock.setTime(Date.parse(restartedAt));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    const makeLayer = (send: "stall" | "accept" | "refuse", sending?: Deferred.Deferred<void>) =>
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Ref.update(sends, (all) => [...all, input.initialMessage?.messageId ?? ""]).pipe(
                  Effect.andThen(
                    sending === undefined ? Effect.void : Deferred.succeed(sending, undefined),
                  ),
                  Effect.andThen(
                    send === "stall"
                      ? Effect.never
                      : send === "refuse"
                        ? Effect.die(new Error("launch refused"))
                        : Effect.succeed({
                            threadId: ThreadId.make("thread:next"),
                            resumed: false,
                          } as never),
                  ),
                ),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              // Nothing accepted the message: the send's own thread never came to exist.
              getThreadShell: (threadId) =>
                Effect.succeed(
                  threadId === "thread:limited" && limitedThread === "alive"
                    ? threadShell(projectId)
                    : (null as never),
                ),
              getProjectThreadRecords: () =>
                Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
    const stopped: Array<Scope.Closeable> = [];
    for (let crash = 1; crash < (testCase.crashes ?? 1); crash += 1) {
      const sending = yield* Deferred.make<void>();
      const process = yield* Scope.make();
      stopped.push(process);
      yield* Layer.buildWithScope(makeLayer("stall", sending), process);
      yield* Deferred.await(sending);
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(makeLayer(testCase.refused === true ? "refuse" : "accept"));
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("1 second");
      }),
    );
    for (const process of stopped) yield* Scope.close(process, Exit.void);

    const all = yield* Ref.get(sends);
    assert.equal(all.length, testCase.sends);
    // Every send is the same occurrence.
    for (const messageId of all) {
      if (testCase.newOccurrence === true) {
        assert.notEqual(messageId, `scheduled-task-message:${fireKey}`);
      } else {
        assert.equal(messageId, `scheduled-task-message:${fireKey}`);
      }
    }
    const [row] = yield* sql<{
      readonly last_run_status: string;
      readonly next_run_at: string | null;
      readonly usage_limit_run_id: string | null;
      readonly usage_limit_attempts: number;
      readonly last_run_error: string | null;
    }>`
      SELECT last_run_status, next_run_at, usage_limit_run_id, usage_limit_attempts, last_run_error
      FROM scheduled_tasks WHERE task_id = 'interrupted'
    `;
    assert.equal(row?.last_run_status, testCase.status ?? "succeeded");
    assert.equal(row?.next_run_at, testCase.nextAfter);
    assert.isNull(row?.usage_limit_run_id);
    // A finished, dropped or missed occurrence leaves no retry count behind.
    assert.equal(row?.usage_limit_attempts, 0);
    if (testCase.missed === true) {
      assert.equal(
        row?.last_run_error,
        "Missed a scheduled run because the server was not running at that time.",
      );
    }
    const [held] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM scheduled_task_consumed_usage_limits
    `;
    assert.equal(held?.count, postponed && testCase.held !== false ? 1 : 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// A crash-left postponed interval run (started 08:00) saved as markRunning leaves it.
const insertSavedPostponedRun = (sql: SqlClient.SqlClient, id: string, createdAt: string) =>
  Effect.gen(function* () {
    const startedAt = utc("08:00");
    const fireKey = `${id}:${Date.parse(startedAt)}:scheduled`;
    yield* insertRow(
      sql,
      { id, next: utc("09:00"), enabled: 1, status: "running", scheduleJson: everyHour },
      createdAt,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAt}, thread_mode = 'new_thread',
          pending_outcome_thread_id = ${`scheduled-task:${fireKey}`},
          pending_outcome_message_id = ${`scheduled-task-message:${fireKey}`},
          usage_limit_attempts = 1,
          usage_limit_thread_id = ${`thread:limited-${id}`}, usage_limit_run_id = 'run:limited'
      WHERE task_id = ${id}
    `;
    yield* sql`
      INSERT INTO scheduled_task_consumed_usage_limits (thread_id, run_id)
      VALUES (${`thread:limited-${id}`}, 'run:limited')
    `;
    return `scheduled-task-message:${fireKey}`;
  });

const replayTestLayer = (
  sends: Ref.Ref<ReadonlyArray<string>>,
  options: {
    readonly beforeLaunch?: Effect.Effect<void>;
    readonly failLaunch?: (messageId: string) => boolean;
    readonly getThreadShell?: (threadId: ThreadId) => Effect.Effect<never>;
    /** Launches keep the thread they name, which then shows the message it took. */
    readonly accepts?: true;
  } = {},
) =>
  ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) => {
            const messageId = input.initialMessage?.messageId ?? "";
            return Ref.update(sends, (all) => [...all, messageId]).pipe(
              Effect.andThen(options.beforeLaunch ?? Effect.void),
              Effect.andThen(
                options.failLaunch?.(messageId) === true
                  ? Effect.fail(new Error("launch refused") as never)
                  : Effect.succeed({
                      threadId: options.accepts ? input.threadId : ThreadId.make("thread:next"),
                      resumed: false,
                    } as never),
              ),
            );
          },
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) =>
            options.getThreadShell?.(threadId) ??
            Effect.succeed((options.accepts ? { projectId: "project:test" } : null) as never),
          getProjectThreadRecords: (_scope, _fields, filter) =>
            Effect.succeed({
              runs: [],
              messages: options.accepts ? (filter?.messageIds ?? []).map((id) => ({ id })) : [],
              turnItems: [],
            } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        NodeCrypto.layer,
        Scheduler.layer,
      ),
    ),
  );

const consumedClaims = (sql: SqlClient.SqlClient) =>
  sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM scheduled_task_consumed_usage_limits
  `.pipe(Effect.map(([row]) => row?.count));

// Startup recovery cancels runs that start before it, so a resend waits for activation like the
// scheduler. Until then the task is reserved, and an occurrence dropped meanwhile gives back its claim.
it.effect.each([
  { action: "none", sends: 1, claims: 1, status: "succeeded" },
  { action: "manual run", sends: 1, claims: 1, status: "succeeded" },
  { action: "delete", sends: 0, claims: 0, status: null },
  { action: "pause", sends: 0, claims: 0, status: "failed" },
] as const)(
  "a resend waits for server activation (meanwhile: $action)",
  ({ action, sends: expectedSends, claims, status }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = ScheduledTaskId.make("parked");
      const messageId = yield* insertSavedPostponedRun(sql, id, utc("07:00"));
      yield* TestClock.setTime(Date.parse(utc("08:01")));
      const gate = yield* Deferred.make<void>();
      const sends = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        assert.deepEqual(yield* Ref.get(sends), []);
        if (action === "manual run") {
          const manual = yield* Effect.exit(service.runNow({ id }));
          assert.isTrue(Exit.isFailure(manual));
        } else if (action === "delete") {
          yield* service.delete({ id });
        } else if (action === "pause") {
          yield* service.setEnabled({ id, enabled: false });
        }
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* Ref.get(sends), expectedSends === 0 ? [] : [messageId]);
        assert.equal(yield* consumedClaims(sql), claims);
        const [row] = yield* sql<{ readonly status: string }>`
          SELECT last_run_status AS status FROM scheduled_tasks WHERE task_id = ${id}
        `;
        assert.equal(row?.status ?? null, status);
      }).pipe(
        Effect.provide(replayTestLayer(sends)),
        Effect.provideService(ServerActivation, Deferred.await(gate)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a resend that dies does not keep another task's resend from going out", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Recovery lists the newest task first.
    const failing = yield* insertSavedPostponedRun(sql, "dies", utc("07:30"));
    const healthy = yield* insertSavedPostponedRun(sql, "healthy", utc("07:00"));
    yield* TestClock.setTime(Date.parse(utc("08:01")));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    let lookups = 0;
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      assert.deepEqual([...(yield* Ref.get(sends))].toSorted(), [failing, healthy].toSorted());
      const [row] = yield* sql<{ readonly status: string }>`
        SELECT last_run_status AS status FROM scheduled_tasks WHERE task_id = 'healthy'
      `;
      assert.equal(row?.status, "succeeded");
    }).pipe(
      Effect.provide(
        replayTestLayer(sends, {
          failLaunch: (messageId) => messageId === failing,
          // Recovery reads the failing send's thread once; the failed resend's read dies.
          getThreadShell: (threadId) =>
            threadId.includes("dies:") && lookups++ > 0
              ? Effect.die(new Error("thread read crashed"))
              : Effect.succeed(null as never),
        }),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run whose release write failed is released later without a second launch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse(utc("08:00")));
    yield* insertRow(
      sql,
      { id: "blocked", next: utc("08:30"), enabled: 1, status: "never", scheduleJson: everyHour },
      utc("07:00"),
    );
    yield* sql`CREATE TRIGGER fail_write BEFORE UPDATE OF last_run_status ON scheduled_tasks
      WHEN OLD.last_run_status = 'running' AND NEW.last_run_status <> 'running'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    const read = sql<{ status: string; next: string | null; count: number }>`
      SELECT last_run_status AS status, next_run_at AS next, run_count AS count
      FROM scheduled_tasks WHERE task_id = 'blocked'
    `.pipe(Effect.map(([row]) => row));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    let attempts = 0;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("blocked");
      yield* service.runNow({ id }).pipe(Effect.exit);
      assert.equal((yield* read)?.status, "running");
      yield* sql`DROP TRIGGER fail_write`;
      yield* TestClock.adjust("10 seconds");
      const released = yield* read;
      assert.equal(released?.status, "failed");
      assert.equal(released?.count, 1);
      assert.equal((yield* Ref.get(sends)).length, 1);
      // The task is due again at its next slot instead of staying "running" for good.
      yield* TestClock.setTime(Date.parse(released?.next ?? "") + 1);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Ref.get(sends)).length, 2);
    }).pipe(
      Effect.provide(
        replayTestLayer(sends, {
          failLaunch: () => attempts++ === 0,
        }),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed recovery write keeps one task back, not the others, and is tried again", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Recovery lists the newest task first.
    const blocked = yield* insertSavedPostponedRun(sql, "blocked", utc("07:30"));
    const healthy = yield* insertSavedPostponedRun(sql, "healthy", utc("07:00"));
    yield* sql`CREATE TRIGGER fail_recovery BEFORE UPDATE ON scheduled_tasks
      WHEN OLD.task_id = 'blocked' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* TestClock.setTime(Date.parse(utc("08:01")));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(yield* Ref.get(sends), [healthy]);
      yield* sql`DROP TRIGGER fail_recovery`;
      yield* TestClock.adjust("30 seconds");
      // Sent once, under the ids the interrupted run saved.
      assert.deepEqual(yield* Ref.get(sends), [healthy, blocked]);
      const rows = yield* sql<{ status: string; count: number }>`
        SELECT last_run_status AS status, run_count AS count FROM scheduled_tasks
      `;
      assert.deepEqual(rows, [
        { status: "succeeded", count: 1 },
        { status: "succeeded", count: 1 },
      ]);
    }).pipe(Effect.provide(replayTestLayer(sends)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run started by hand takes the row a failed recovery write left running", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const interrupted = yield* insertSavedPostponedRun(sql, "blocked", utc("07:30"));
    yield* sql`CREATE TRIGGER fail_recovery BEFORE UPDATE ON scheduled_tasks
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* TestClock.setTime(Date.parse(utc("08:01")));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* sql`DROP TRIGGER fail_recovery`;
      yield* service.runNow({ id: ScheduledTaskId.make("blocked") });
      yield* TestClock.adjust("30 seconds");
      const sent = yield* Ref.get(sends);
      assert.equal(sent.length, 1);
      assert.notEqual(sent[0], interrupted);
    }).pipe(Effect.provide(replayTestLayer(sends)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// The claim and the row change together, so the thread and the task never both own the run.
it.effect("a paused task's failed recovery write keeps the postponed run it consumed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ScheduledTaskId.make("blocked");
    const interrupted = yield* insertSavedPostponedRun(sql, id, utc("07:30"));
    yield* sql`UPDATE scheduled_tasks SET enabled = 0`;
    yield* sql`CREATE TRIGGER fail_recovery BEFORE UPDATE OF last_run_status ON scheduled_tasks
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* TestClock.setTime(Date.parse(utc("08:01")));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      assert.equal(yield* consumedClaims(sql), 1);
      yield* sql`DROP TRIGGER fail_recovery`;
      yield* service.setEnabled({ id, enabled: true });
      yield* TestClock.adjust("30 seconds");
      // The task sends it, so the thread must still be held from resuming it.
      assert.deepEqual(yield* Ref.get(sends), [interrupted]);
      assert.equal(yield* consumedClaims(sql), 1);
    }).pipe(Effect.provide(replayTestLayer(sends)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { outcome: "refused", claims: 0 },
  { outcome: "accepted", claims: 1 },
] as const)(
  "a $outcome manual run takes over the postponed run a failed recovery left",
  ({ outcome, claims }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertSavedPostponedRun(sql, "blocked", utc("07:30"));
      yield* sql`CREATE TRIGGER fail_recovery BEFORE UPDATE ON scheduled_tasks
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      yield* TestClock.setTime(Date.parse(utc("08:01")));
      const sends = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* sql`DROP TRIGGER fail_recovery`;
        yield* service.runNow({ id: ScheduledTaskId.make("blocked") });
        yield* TestClock.adjust("30 seconds");
        assert.equal((yield* Ref.get(sends)).length, 1);
        assert.equal(yield* consumedClaims(sql), claims);
      }).pipe(Effect.provide(replayTestLayer(sends, { failLaunch: () => outcome === "refused" })));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a manual run leaves the row alone while its recovery still cannot be written", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const interrupted = yield* insertSavedPostponedRun(sql, "blocked", utc("07:30"));
    yield* sql`CREATE TRIGGER fail_recovery BEFORE UPDATE OF next_run_at ON scheduled_tasks
      WHEN NEW.last_run_at IS OLD.last_run_at BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* TestClock.setTime(Date.parse(utc("08:01")));
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const manual = yield* Effect.exit(service.runNow({ id: ScheduledTaskId.make("blocked") }));
      assert.isTrue(Exit.isFailure(manual));
      assert.deepEqual(yield* Ref.get(sends), []);
      yield* sql`DROP TRIGGER fail_recovery`;
      yield* TestClock.adjust("30 seconds");
      assert.deepEqual(yield* Ref.get(sends), [interrupted]);
    }).pipe(Effect.provide(replayTestLayer(sends)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// The thread took the first launch's message, but every write after it failed.
const unrecordedLaunch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadMode: "continue" | "new_thread",
) {
  yield* TestClock.setTime(Date.parse(utc("08:00")));
  yield* insertRow(
    sql,
    { id: "first", next: utc("08:30"), enabled: 1, status: "never", scheduleJson: everyHour },
    utc("07:00"),
  );
  yield* sql`UPDATE scheduled_tasks SET thread_mode = ${threadMode}`;
  const threadId = `scheduled-task:first:${Date.parse(utc("08:00"))}:manual`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json)
    VALUES (${threadId}, 'project:test', 'task', 'codex', 'full-access', 'default',
      ${utc("08:00")}, ${utc("08:00")}, '{}')
  `;
  yield* sql`CREATE TRIGGER fail_write BEFORE UPDATE ON scheduled_tasks
    WHEN OLD.last_run_status = 'running' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
  return threadId;
});

it.effect.each(["continue", "new_thread"] as const)(
  "a first launch whose writes all failed keeps its thread once released (%s)",
  (threadMode) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* unrecordedLaunch(sql, threadMode);
      const sends = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* Effect.exit(service.runNow({ id: ScheduledTaskId.make("first") }));
        yield* sql`DROP TRIGGER fail_write`;
        yield* TestClock.adjust("10 seconds");
        const [row] = yield* sql<{ status: string; thread: string | null }>`
          SELECT last_run_status AS status, thread_id AS thread FROM scheduled_tasks
        `;
        assert.deepEqual(row, {
          status: "failed",
          thread: threadMode === "continue" ? threadId : null,
        });
      }).pipe(Effect.provide(replayTestLayer(sends, { accepts: true })));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a late release does not fail a newer run that started at the same time", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse(utc("08:00")));
    yield* insertRow(
      sql,
      { id: "twice", next: utc("08:30"), enabled: 1, status: "never", scheduleJson: everyHour },
      utc("07:00"),
    );
    yield* sql`CREATE TRIGGER fail_write BEFORE UPDATE OF last_run_status ON scheduled_tasks
      WHEN OLD.last_run_status = 'running' AND NEW.last_run_status <> 'running'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    const reading = yield* Deferred.make<void>();
    const read = yield* Deferred.make<void>();
    const launch = yield* Deferred.make<void>();
    let holdNextRead = false;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("twice");
      yield* Effect.exit(service.runNow({ id }));
      yield* sql`DROP TRIGGER fail_write`;
      holdNextRead = true;
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(reading);
      // The clock steps back to the first run's start while the poll still reads its thread.
      yield* TestClock.setTime(Date.parse(utc("08:00")));
      const second = yield* service.runNow({ id }).pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(read, undefined);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(launch, undefined);
      const secondExit = yield* Fiber.join(second);
      const [row] = yield* sql<{ status: string }>`
        SELECT last_run_status AS status FROM scheduled_tasks
      `;
      assert.equal(row?.status, Exit.isSuccess(secondExit) ? "succeeded" : "failed");
      // The task is free again once the release is through.
      const third = yield* service.runNow({ id });
      assert.equal(third.task.lastRunStatus, "succeeded");
    }).pipe(
      Effect.provide(
        replayTestLayer(sends, {
          beforeLaunch: Effect.suspend(() =>
            holdNextRead || Deferred.isDoneUnsafe(reading) ? Deferred.await(launch) : Effect.void,
          ),
          getThreadShell: () =>
            Effect.suspend(() => {
              if (!holdNextRead) return Effect.succeed(null as never);
              holdNextRead = false;
              return Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(read)),
                Effect.as(null as never),
              );
            }),
        }),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task whose first binding write failed still keeps its first thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse(utc("08:00")));
    yield* insertRow(
      sql,
      { id: "bind", next: utc("08:30"), enabled: 1, status: "never", scheduleJson: everyHour },
      utc("07:00"),
    );
    yield* sql`UPDATE scheduled_tasks SET thread_mode = 'continue'`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json)
      VALUES ('thread:next', 'project:test', 'task', 'codex', 'full-access', 'default', ${utc("08:00")}, ${utc("08:00")}, '{}')
    `;
    // FAIL keeps the trigger's insert, so only the first write is rejected.
    yield* sql`CREATE TEMP TABLE failed_binding (thread_id TEXT)`;
    yield* sql`
      CREATE TEMP TRIGGER fail_first_binding BEFORE UPDATE OF thread_id ON scheduled_tasks
      WHEN NEW.thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM failed_binding)
      BEGIN
        INSERT INTO failed_binding VALUES (NEW.thread_id);
        SELECT RAISE(FAIL, 'binding write failed');
      END
    `;
    const sends = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.runNow({ id: ScheduledTaskId.make("bind") });
      assert.equal((yield* sql`SELECT 1 FROM failed_binding`).length, 1);
      assert.equal(task.lastRunStatus, "succeeded");
      assert.equal(task.threadId, "thread:next");
    }).pipe(Effect.provide(replayTestLayer(sends)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a manual run finishes after its caller stops waiting", () =>
  Effect.gen(function* () {
    const launched = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Deferred.succeed(launched, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ threadId: ThreadId.make("thread:manual"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:caller-gone"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: ProjectId.make("project:test"),
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const caller = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(launched);
      yield* Fiber.interrupt(caller);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("1 second");
      const current = (yield* service.list()).tasks.find((each) => each.id === task.id);
      assert.equal(current?.lastRunStatus, "succeeded");
      assert.equal(current?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.die("test dispatch failure")),
              ),
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const threadId = ThreadId.make("thread:deleted-during-run");
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deleting the thread a run opened ends that run and keeps the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:opened-by-run");
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:opens-thread"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'succeeded', pending_outcome_thread_id = ${threadId},
            pending_outcome_message_id = 'message:opened-by-run'
        WHERE task_id = ${task.id}
      `;
      assert.equal(reportedScheduledRunStatus((yield* service.list()).tasks[0]!), "running");

      yield* service.deleteForThread(threadId);

      const [kept] = (yield* service.list()).tasks;
      assert.equal(kept?.id, task.id);
      assert.equal(reportedScheduledRunStatus(kept!), "failed");
      assert.equal(kept?.lastRunError, "The run was cancelled.");
    }).pipe(
      Effect.provide(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: false },
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: true },
  { status: "failed", error: "Weekly usage limit reached", mode: "auto", heldWarning: false },
  // A declined steer: run:2 completes without it and the message moves on to run:3.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
  },
  // The turn completes before the steer lands; its fallback moves the message to run:3 only
  // once the steer settles.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
    lateFallback: true,
  },
  { status: "completed", error: null, mode: "queue", heldWarning: false },
  { status: "cancelled", error: "The run was cancelled.", mode: "queue", heldWarning: false },
  { status: "interrupted", error: "The run was stopped.", mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: true },
  // Promoted to steer the active run: its own run is cancelled, its message joins run:1.
  {
    status: "cancelled",
    error: null,
    mode: "queue",
    heldWarning: true,
    movedTo: { runId: "run:1", status: "completed" },
  },
] as const)("a $mode run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const messageRun = yield* Ref.make("run:2");
    const run = { id: "run:2", status: outcome.status, rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            awaitActiveSteerDelivery: () =>
              "lateFallback" in outcome ? Ref.set(messageRun, "run:3") : Effect.void,
            getProjectThreadRecords: (_thread, _kinds, filter) =>
              Effect.map(
                Effect.all([Ref.get(sent), Ref.get(messageRun)]),
                ([userMessageId, runId]) =>
                  ({
                    runs: [
                      { id: "run:1", status: "completed", userMessageId: "message:earlier" },
                      {
                        ...run,
                        userMessageId: outcome.mode === "queue" ? userMessageId : "message:active",
                      },
                      ...("movedTo" in outcome && outcome.movedTo.runId === "run:3"
                        ? [{ id: "run:3", status: outcome.movedTo.status, userMessageId }]
                        : []),
                    ].filter(
                      (candidate) =>
                        filter?.runIds === undefined ||
                        filter.runIds.includes(candidate.id as never),
                    ),
                    messages: [{ id: userMessageId, runId }],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: "run:2",
                        nodeId: "node:root",
                        failure: { message: "Weekly usage limit reached" },
                      },
                    ],
                  }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.andThen(
                  "lateFallback" in outcome
                    ? Effect.void
                    : Ref.set(messageRun, "movedTo" in outcome ? outcome.movedTo.runId : "run:2"),
                ),
                Effect.as({
                  threadId: input.threadId,
                  run: {
                    ...run,
                    id: input.runId,
                    userMessageId: "",
                    status:
                      "movedTo" in outcome && input.runId === outcome.movedTo.runId
                        ? outcome.movedTo.status
                        : outcome.status,
                  },
                  timedOut: false,
                } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        sendMode: outcome.mode,
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: ThreadId.make("thread:quota"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);
      if (outcome.heldWarning) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }
      const failed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter(
          (current) =>
            current?.lastRunError === outcome.error && current.lastRunInProgress !== true,
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(ended, undefined);
      const recorded = Option.getOrUndefined(yield* Fiber.join(failed));
      assert.equal(recorded?.lastRunError, outcome.error);
      assert.equal(recorded?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run whose thread is deleted stops being in progress, now or after a restart", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:deleted-thread");
    const threadId = ThreadId.make("thread:deleted");
    const deleted = yield* Ref.make(false);
    const waiting = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", rootNodeId: "node:root" };
    // As the real service does, every read fails once the thread is deleted.
    const present = Ref.get(deleted).pipe(
      Effect.flatMap((gone) =>
        gone
          ? Effect.fail(
              new ThreadManagementService.ThreadManagementThreadNotFoundError({
                projectId,
                threadId,
              }),
            )
          : Effect.void,
      ),
    );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () =>
              Effect.map(Ref.get(deleted), (gone) => (gone ? null : threadShell(projectId))),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getProjectThreadRecords: () =>
              present.pipe(
                Effect.andThen(Ref.get(sent)),
                Effect.map(
                  (userMessageId) =>
                    ({
                      runs: [{ ...run, status: "running", userMessageId }],
                      messages: [{ id: userMessageId, runId: run.id }],
                      turnItems: [],
                    }) as never,
                ),
              ),
            waitForThread: () =>
              Deferred.succeed(waiting, undefined).pipe(
                Effect.andThen(Deferred.await(ended)),
                Effect.andThen(present),
                Effect.as({ threadId, run: null, timedOut: false } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    const settled = Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const task = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks[0]),
        Stream.filter((current) => current?.lastRunInProgress !== true),
        Stream.runHead,
        Effect.timeoutOption("1 second"),
        Effect.map(Option.flatten),
        Effect.forkChild,
      );
      yield* Deferred.succeed(ended, undefined);
      yield* TestClock.adjust("1 second");
      return Option.getOrUndefined(yield* Fiber.join(task));
    });
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-thread"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-02T07:00:00.000Z" },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      yield* Deferred.await(waiting);
      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);
      yield* Ref.set(deleted, true);
      assert.equal((yield* settled)?.id, task.id);
    }).pipe(Effect.provide(layer));
    // A record an earlier version left behind.
    yield* sql`UPDATE scheduled_tasks SET pending_outcome_thread_id = ${threadId},
      pending_outcome_message_id = ${yield* Ref.get(sent)}`;
    yield* settled.pipe(
      Effect.tap((task) => Effect.sync(() => assert.isDefined(task))),
      Effect.provide(layer),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run's outcome is recorded when its thread moves to another project meanwhile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const threadId = ThreadId.make("thread:moving");
    const current = yield* Ref.make(ProjectId.make("project:before"));
    const waiting = yield* Deferred.make<void>();
    const moved = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", rootNodeId: "node:root" };
    // As the real service does, every read fails once the thread left the project it names.
    const inProject = (input: { readonly projectId: ProjectId }) =>
      Ref.get(current).pipe(
        Effect.flatMap((projectId) =>
          projectId === input.projectId
            ? Effect.void
            : Effect.fail(
                new ThreadManagementService.ThreadManagementThreadNotFoundError({
                  projectId: input.projectId,
                  threadId,
                }),
              ),
        ),
      );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.map(Ref.get(current), threadShell),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            getProjectThreadRecords: (input) =>
              inProject(input).pipe(
                Effect.andThen(Ref.get(sent)),
                Effect.map(
                  (userMessageId) =>
                    ({
                      runs: [{ ...run, status: "running", userMessageId }],
                      messages: [{ id: userMessageId, runId: run.id }],
                      turnItems: [
                        {
                          type: "error",
                          status: "failed",
                          runId: run.id,
                          nodeId: run.rootNodeId,
                          failure: { message: "The provider stopped" },
                        },
                      ],
                    }) as never,
                ),
              ),
            waitForThread: (input) =>
              Deferred.succeed(waiting, undefined).pipe(
                Effect.andThen(Deferred.await(moved)),
                Effect.andThen(inProject(input)),
                Effect.as({
                  threadId,
                  run: { ...run, status: "failed" },
                  timedOut: false,
                } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:moving"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:before"),
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      yield* Deferred.await(waiting);
      const failed = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "failed"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Ref.set(current, ProjectId.make("project:after"));
      yield* Deferred.succeed(moved, undefined);
      yield* Fiber.join(failed);
      assert.equal((yield* service.list()).tasks[0]?.lastRunError, "The provider stopped");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", status: "completed", rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }], messages: [] }) as never,
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "succeeded"),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(recorded))?.nextRunAt);
      yield* Deferred.succeed(ended, undefined);
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// Runs a one-time task at its time, ends its turn with `runStatus`, and returns what is stored.
const runOneTimeTaskToOutcome = (options: {
  readonly runStatus: "completed" | "failed";
  /** `"unreadable"` makes reading the settings fail when the turn ends. */
  readonly deleteOneTimeTasksAfterSuccess: boolean | "unreadable";
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const outcomeRead = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", status: options.runStatus, rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          options.deleteOneTimeTasksAfterSuccess === "unreadable"
            ? Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-file",
                    cause: new Error("unreadable"),
                  }),
                ),
              })
            : ServerSettings.layerTest({
                deleteOneTimeTasksAfterSuccess: options.deleteOneTimeTasksAfterSuccess,
              }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) =>
                  ({
                    runs: [{ ...run, userMessageId }],
                    turnItems: [],
                    messages: [],
                  }) as never,
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.tap(() => Deferred.succeed(outcomeRead, undefined)),
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => current?.lastRunStatus === "succeeded"),
          Stream.runHead,
        ),
      );
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(dispatched);
      yield* Deferred.succeed(ended, undefined);
      yield* Deferred.await(outcomeRead);
      yield* TestClock.adjust("1 second");
      return (yield* service.list()).tasks;
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time task stays when deleting it after success is off", () =>
  Effect.gen(function* () {
    const [kept, ...rest] = yield* runOneTimeTaskToOutcome({
      runStatus: "completed",
      deleteOneTimeTasksAfterSuccess: false,
    });
    assert.equal(kept?.id, "task:once");
    assert.lengthOf(rest, 0);
    assert.equal(kept?.lastRunStatus, "succeeded");
    assert.isNull(kept?.nextRunAt);
  }),
);

it.effect("a one-time task stays when the setting cannot be read after success", () =>
  Effect.gen(function* () {
    const [kept, ...rest] = yield* runOneTimeTaskToOutcome({
      runStatus: "completed",
      deleteOneTimeTasksAfterSuccess: "unreadable",
    });
    assert.equal(kept?.id, "task:once");
    assert.lengthOf(rest, 0);
    assert.equal(kept?.lastRunStatus, "succeeded");
  }),
);

it.effect("a one-time task whose turn failed stays even when deleting after success is on", () =>
  Effect.gen(function* () {
    const [kept, ...rest] = yield* runOneTimeTaskToOutcome({
      runStatus: "failed",
      deleteOneTimeTasksAfterSuccess: true,
    });
    assert.equal(kept?.id, "task:once");
    assert.lengthOf(rest, 0);
    assert.equal(kept?.lastRunStatus, "failed");
  }),
);

it.effect("a paused one-time task run by hand before its time is kept", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const outcomeRead = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = { id: "run:1", status: "completed", rootNodeId: "node:root" };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }], messages: [] }) as never,
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.tap(() => Deferred.succeed(outcomeRead, undefined)),
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.setEnabled({ id: task.id, enabled: false });
      yield* service.runNow({ id: task.id });
      yield* Deferred.succeed(ended, undefined);
      yield* Deferred.await(outcomeRead);
      yield* TestClock.adjust("1 second");
      const [kept] = (yield* service.list()).tasks;
      assert.equal(kept?.id, task.id);
      assert.equal(kept?.runCount, 1);
      const resumed = yield* service.setEnabled({ id: task.id, enabled: true });
      assert.equal(resumed.task.nextRunAt, "2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { name: "prepares the same run again", next: "wait" },
  { name: "runs again before the task's gate script is asked", next: "gate" },
  { name: "is still waiting after a restart", next: "restart" },
  { name: "is dropped by a save", next: "save" },
  { name: "is dropped once the thread's own Retry prepares the run", next: "retry" },
  { name: "is dropped with the thread", next: "delete" },
  { name: "is not planned for a failure Git did not call temporary", next: "permanent" },
] as const)("a one-time run's retry after an unreachable remote $name", ({ next }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const runId = RunId.make("run:unreachable");
    const launches = yield* Ref.make(0);
    const retries = yield* Ref.make<ReadonlyArray<string>>([]);
    const messageId = yield* Ref.make("");
    const threadId = yield* Ref.make<ThreadId | null>(null);
    const status = yield* SubscriptionRef.make("preparing");
    const currentRun = Effect.all([SubscriptionRef.get(status), Ref.get(messageId)]).pipe(
      Effect.map(([status, userMessageId]) => ({
        id: runId,
        ordinal: 1,
        status,
        userMessageId,
        rootNodeId: "node:root",
        startedAt: null,
      })),
    );
    const records = (kinds: ReadonlyArray<string>) =>
      Effect.map(
        currentRun,
        (run) =>
          ({
            runs: [run],
            messages: [{ id: run.userMessageId, runId }],
            turnItems:
              kinds.includes("turnItems") && run.status === "failed"
                ? [
                    {
                      id: "turn-item:error",
                      runId,
                      nodeId: "node:root",
                      ordinal: 99,
                      type: "error",
                      status: "failed",
                      failure: {
                        class: "validation_error",
                        message: "Git could not reach the remote.",
                        code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
                        retryable: next !== "permanent",
                      },
                    },
                  ]
                : [],
          }) as never,
      );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.update(launches, (count) => count + 1).pipe(
                Effect.andThen(Ref.set(messageId, input.initialMessage!.messageId!)),
                Effect.andThen(Ref.set(threadId, input.threadId!)),
                Effect.as({ threadId: input.threadId } as never),
              ),
            retryPreparation: (input) =>
              Ref.update(retries, (runIds) => [...runIds, input.runId]).pipe(
                Effect.andThen(SubscriptionRef.set(status, "preparing")),
                Effect.as({} as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getThreadRecords: (_threadId, kinds) => records(kinds),
            getProjectThreadRecords: (_thread, kinds) => records(kinds),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () =>
              SubscriptionRef.changes(status).pipe(
                Stream.mapEffect(() => currentRun),
                Stream.map((payload) => ({ event: { type: "run.updated", payload } }) as never),
              ),
            waitForThread: (input) =>
              SubscriptionRef.changes(status).pipe(
                Stream.filter((current) => current === "failed" || current === "completed"),
                Stream.runHead,
                Effect.andThen(currentRun),
                Effect.map((run) => ({ threadId: input.threadId, run, timedOut: false }) as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    const input = {
      id: ScheduledTaskId.make("task:unreachable"),
      title: "Release notes",
      prompt: "Draft the release notes",
      enabled: true,
      schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
      projectId,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
    } satisfies ScheduledTaskUpsertInput;
    const taskWhen = (matches: (status: string, nextRunAt: string | null) => boolean) =>
      Effect.flatMap(ScheduledTaskService.ScheduledTaskService, (service) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === input.id)),
          Stream.filter(
            (current) => current !== undefined && matches(current.lastRunStatus, current.nextRunAt),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
      );
    // The retried run is still the task's run: finishing it uses the task up.
    const finishes = Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const retried = yield* Effect.forkChild(
        taskWhen((status, nextRunAt) => status === "succeeded" && nextRunAt === null),
      );
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(retried);
      assert.deepEqual(yield* Ref.get(retries), [runId]);
      const removed = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.length === 0),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(status, "completed");
      yield* Fiber.join(removed);
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(input);
      const dispatched = yield* Effect.forkChild(taskWhen((status) => status === "succeeded"));
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(dispatched);
      const failed = yield* Effect.forkChild(taskWhen((status) => status === "failed"));
      yield* SubscriptionRef.set(status, "failed");
      const armed = yield* Fiber.join(failed);
      if (next === "permanent") {
        assert.isNull(armed!.nextRunAt);
        yield* TestClock.adjust("2 hours");
        assert.deepEqual(yield* Ref.get(retries), []);
        return;
      }
      assert.isAbove(Date.parse(armed!.nextRunAt!), Date.parse("2026-11-01T07:02:00.000Z"));
      if (next === "restart") return;
      if (next === "gate") {
        // No process runner is provided, so a gate that was asked would fail the run.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET gate_script = 'exit 1'`;
      }
      if (next === "wait" || next === "gate") return yield* finishes;
      const dropped = yield* Effect.forkChild(taskWhen((_, nextRunAt) => nextRunAt === null));
      if (next === "save") yield* service.upsert({ ...input, prompt: "Draft the changelog" });
      if (next === "retry") yield* SubscriptionRef.set(status, "preparing");
      if (next === "delete") yield* service.deleteForThread((yield* Ref.get(threadId))!);
      const current = yield* Fiber.join(dropped);
      assert.equal(current?.lastRunStatus, next === "retry" ? "succeeded" : "failed");
      yield* TestClock.adjust("2 hours");
      assert.deepEqual(yield* Ref.get(retries), []);
      assert.isNull((yield* service.list()).tasks[0]?.nextRunAt);
    }).pipe(Effect.provide(layer));
    if (next === "restart") yield* finishes.pipe(Effect.provide(layer));
    assert.equal(yield* Ref.get(launches), 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a declined steer reads as queued until its own run starts, however long it waits", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const sent = yield* Ref.make("");
    const messageRun = yield* Ref.make("run:active");
    const requeuedStatus = yield* Ref.make("queued");
    const declined = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const queuedWaits = yield* Ref.make(0);
    const waitingAgain = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.set(sent, input.messageId).pipe(Effect.as({ delivery: "steered" } as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getThreadEventSequence: () => Effect.succeed(0),
            // The provider declines the steer and the message moves into its own queued run.
            streamStoredEventsFrom: () =>
              Stream.fromEffect(
                Deferred.await(declined).pipe(
                  Effect.andThen(Ref.get(sent)),
                  Effect.map(
                    (userMessageId) =>
                      ({
                        event: { type: "run.created", payload: { id: "run:3", userMessageId } },
                      }) as never,
                  ),
                ),
              ).pipe(Stream.concat(Stream.never)),
            getProjectThreadRecords: (_thread, _kinds, filter) =>
              Effect.map(
                Effect.all([Ref.get(sent), Ref.get(messageRun), Ref.get(requeuedStatus)]),
                ([userMessageId, runId, status]) =>
                  ({
                    runs: [
                      { id: "run:active", status: "running", userMessageId: "message:active" },
                      { id: "run:3", status, userMessageId },
                    ].filter((run) => filter?.runIds?.includes(run.id as never) ?? true),
                    messages: [{ id: userMessageId, runId }],
                  }) as never,
              ),
            waitForThread: (input) =>
              input.untilStarted === true
                ? // The first queued wait times out after a day; the watch waits again.
                  Ref.getAndUpdate(queuedWaits, (count) => count + 1).pipe(
                    Effect.flatMap((count) =>
                      count === 0
                        ? Effect.succeed("queued")
                        : Deferred.succeed(waitingAgain, undefined).pipe(
                            Effect.andThen(Deferred.await(started)),
                            Effect.andThen(Ref.get(requeuedStatus)),
                          ),
                    ),
                    Effect.map(
                      (status) =>
                        ({
                          threadId: input.threadId,
                          run: { id: input.runId, status },
                          timedOut: status === "queued",
                        }) as never,
                    ),
                  )
                : Effect.never,
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:watchdog"),
        title: "Watchdog",
        sendMode: "auto",
        prompt: "Check on the subagents",
        enabled: true,
        schedule: { type: "interval", everyMs: 1_200_000 },
        projectId,
        threadId: ThreadId.make("thread:coordinator"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const until = (predicate: (queued: boolean) => boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => predicate(current?.lastRunQueued === true)),
          Stream.runHead,
          Effect.forkChild,
        );
      yield* service.runNow({ id: task.id });
      assert.notEqual((yield* service.list()).tasks[0]?.lastRunQueued, true);

      const queued = yield* until((isQueued) => isQueued);
      yield* Ref.set(messageRun, "run:3");
      yield* Deferred.succeed(declined, undefined);
      yield* Fiber.join(queued);

      const delivered = yield* until((isQueued) => !isQueued);
      yield* Deferred.await(waitingAgain);
      yield* Ref.set(requeuedStatus, "running");
      yield* Deferred.succeed(started, undefined);
      yield* Fiber.join(delivered);
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "succeeded");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const saving = yield* Deferred.make<void>();
    const resumeSave = yield* Deferred.make<void>();
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string; mode: string }>>(
      [],
    );
    // Saving reads it first. Then the rebind lands, and the promotion commits between the shell
    // read and the retry.
    const shellProjects = yield* Ref.make([promoted, scratch, promoted]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.updateAndGet(sends, (all) => [
                ...all,
                { projectId: input.projectId, commandId: input.commandId, mode: input.mode },
              ]).pipe(
                Effect.flatMap((all) =>
                  all.length < 3
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementThreadNotFoundError({
                          projectId: input.projectId,
                          threadId: input.threadId,
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadShell: () =>
              Ref.modify(shellProjects, ([next, ...rest]) => [threadShell(next ?? promoted), rest]),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () =>
              Deferred.succeed(saving, undefined).pipe(
                Effect.andThen(Deferred.await(resumeSave)),
                Effect.as(true),
              ),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const threadId = ThreadId.make("thread:promoted-during-run");
      const input: ScheduledTaskUpsertInput = {
        id: ScheduledTaskId.make("task:promoted-during-run"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: promoted,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      yield* service.upsert({ ...input, sendMode: "auto" });
      // A save from a client or tool that predates the mode keeps it.
      const { task } = yield* service.upsert(input);

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
      assert.deepEqual(new Set(attempts.map((attempt) => attempt.mode)), new Set(["auto"]));
      const staleSave = yield* service
        .upsert({
          ...input,
          workspaceStrategy: { type: "worktree", branch: "task", baseRef: "main" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(saving);
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* Deferred.succeed(resumeSave, undefined);
      assert.equal((yield* Fiber.join(staleSave)).task.sendMode, "queue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (n) => n + 1).pipe(
                Effect.as({ threadId: launched, resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                deletedAt: null,
                archivedAt: null,
                projectId: ProjectId.make("project:test"),
              } as never),
            sendToThread: (input) =>
              Ref.update(sends, (all) => [
                ...all,
                {
                  threadId: input.threadId,
                  ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
                },
              ]).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an unbound task's launch carries its name as a chosen title", () =>
  Effect.gen(function* () {
    const launchInputs = yield* Ref.make<
      Array<{ readonly title: string; readonly titleRenamed: boolean | undefined }>
    >([]);
    const launched = ThreadId.make("thread:named-task");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          ServerSettings.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.update(launchInputs, (all) => [
                ...all,
                { title: input.title, titleRenamed: input.titleRenamed },
              ]).pipe(Effect.as({ threadId: launched, resumed: false } as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:named");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      yield* service.runNow({ id });

      assert.deepEqual(yield* Ref.get(launchInputs), [
        { title: "Nightly triage", titleRenamed: true },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a refused dispatch records its refusal, and opaque causes stay generic", () =>
  Effect.gen(function* () {
    const refusal = "Thread thread:refused was stopped.";
    const refused = (cause: unknown) =>
      new OrchestratorDispatchError({
        commandId: CommandId.make("command:refused"),
        commandType: "message.dispatch",
        cause,
      });
    const generic = refused(undefined).message;
    const cases = [
      [refusal, refusal],
      ["   ", generic],
      [new Error("private-nested-secret"), generic],
    ] as const;
    const failure = yield* Ref.make<unknown>(undefined);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
            sendToThread: () =>
              Ref.get(failure).pipe(Effect.flatMap((cause) => Effect.fail(refused(cause)))),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:refused"),
        title: "Refused dispatch",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadId: ThreadId.make("thread:refused"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      for (const [cause, expected] of cases) {
        yield* Ref.set(failure, cause);
        const result = yield* service.runNow({ id: task.id });
        assert.equal(result.task.lastRunStatus, "failed");
        assert.equal(result.task.lastRunError, expected);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a first run whose thread was deleted before it bound removes the task", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread:deleted"),
                resumed: false,
              } as never),
          }),
          // Deleted before the binding landed, so its cleanup found no task to remove.
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ deletedAt: DateTime.makeUnsafe("2026-11-03T00:00:00Z") } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:thread-deleted-mid-launch"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      assert.deepEqual((yield* service.list()).tasks, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["recreated under the same id", "moved to another project"] as const)(
  "a first run never binds its thread to a task %s",
  (change) =>
    Effect.gen(function* () {
      const launching = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Deferred.succeed(launching, undefined).pipe(
                  Effect.andThen(Deferred.await(proceed)),
                  Effect.as({
                    threadId: ThreadId.make("thread:old-generation"),
                    resumed: false,
                  } as never),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:recreated-mid-launch"),
          title: "Triage",
          prompt: "Triage new issues",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          threadMode: "fresh_session",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        yield* service.upsert(input);
        const run = yield* Effect.forkChild(service.runNow({ id: input.id }));
        yield* Deferred.await(launching);
        if (change === "recreated under the same id") {
          yield* service.delete({ id: input.id });
          yield* TestClock.adjust("1 second");
          yield* service.upsert(input);
        } else {
          yield* service.upsert({ ...input, projectId: ProjectId.make("project:moved") });
        }
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.await(run);

        const replacement = (yield* service.list()).tasks.find((task) => task.id === input.id);
        assert.equal(replacement?.threadId, null);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "resolve-project",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "Project no longer exists.",
                }),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project no longer exists.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: ThreadId.make("thread:bound") });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = "2026-11-05T00:00:00.000Z";
    const shells = yield* Ref.make<ReadonlyMap<ThreadId, never>>(
      new Map([
        [destination, threadShell(project)],
        [ThreadId.make("thread:archived"), threadShell(project, { archivedAt })],
        [ThreadId.make("thread:deleted"), threadShell(project, { deletedAt: archivedAt })],
        [ThreadId.make("thread:other-project"), threadShell(otherProject)],
      ]),
    );
    const consumed = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(Effect.map((all) => all.get(threadId) ?? null)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({
            consume: () => Ref.update(consumed, (count) => count + 1).pipe(Effect.as("secret")),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* Ref.update(shells, (all) =>
        new Map(all).set(destination, threadShell(project, { archivedAt })),
      );
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run interrupted right after it reserves the task does not block the next run", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (n) => n + 1).pipe(
                Effect.as({ threadId: ThreadId.make("thread:launched"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:interrupted-reservation"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // The reservation is the first Set.add of the task id; interrupt the run right there.
      const add = Set.prototype.add;
      let interrupted = false;
      const first = yield* Effect.gen(function* () {
        using _reserve = vi.spyOn(Set.prototype, "add").mockImplementation(function (
          this: Set<unknown>,
          value: unknown,
        ) {
          const result = add.call(this, value);
          if (value === task.id && !interrupted) {
            interrupted = true;
            Fiber.getCurrent()?.interruptUnsafe();
          }
          return result;
        });
        return yield* service
          .runNow({ id: task.id })
          .pipe(Effect.forkChild, Effect.flatMap(Fiber.await));
      });
      assert.isTrue(interrupted);
      assert.isTrue(Exit.hasInterrupts(first));

      const second = yield* service.runNow({ id: task.id });
      assert.equal(second.threadId, ThreadId.make("thread:launched"));
      assert.equal(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "completed", first: "on", later: "on", expected: "removed" },
  { status: "completed", first: "off", later: "on", expected: "kept" },
  { status: "completed", first: "unreadable", later: "on", expected: "kept" },
  { status: "cancelled", first: "on", later: "on", expected: "failed" },
] as const)(
  "a one-time run dispatched before a restart records its $status turn once, with delete setting $first then $later",
  ({ status, first, later, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const turn = yield* Ref.make<"running" | typeof status>("running");
      const watched = yield* Deferred.make<void>();
      const makeLayer = (setting: "on" | "off" | "unreadable") =>
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              setting === "unreadable"
                ? Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.fail(
                      new ServerSettingsError({
                        settingsPath: "<memory>",
                        operation: "normalize",
                        cause: "unreadable",
                      }),
                    ),
                  })
                : ServerSettings.layerTest({ deleteOneTimeTasksAfterSuccess: setting === "on" }),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: (input) =>
                  Ref.update(sent, (ids) => [...ids, input.messageId]).pipe(Effect.as({} as never)),
                getThreadShell: () => Effect.succeed(threadShell(projectId)),
                getProjectThreadRecords: () =>
                  Effect.gen(function* () {
                    const run = {
                      id: "run:1",
                      status: yield* Ref.get(turn),
                      rootNodeId: "node:root",
                    };
                    const userMessageId = (yield* Ref.get(sent))[0];
                    return {
                      runs: [{ ...run, userMessageId }],
                      messages: [{ id: userMessageId, runId: run.id }],
                      turnItems: [],
                    } as never;
                  }),
                getThreadEventSequence: () => Effect.succeed(0),
                streamStoredEventsFrom: () => Stream.never,
                waitForThread: (input) =>
                  Effect.gen(function* () {
                    const current = yield* Ref.get(turn);
                    // The first server stops while the turn is still going.
                    if (current === "running")
                      return yield* Deferred.succeed(watched, undefined).pipe(
                        Effect.andThen(Effect.never),
                      );
                    return {
                      threadId: input.threadId,
                      run: { id: "run:1", status: current, rootNodeId: "node:root" },
                      timedOut: false,
                    } as never;
                  }),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
      const pendingCount = Effect.map(
        sql<{ readonly pending: number }>`
          SELECT COUNT(*) AS pending FROM scheduled_tasks
          WHERE pending_outcome_message_id IS NOT NULL OR pending_outcome_thread_id IS NOT NULL
        `,
        (rows) => rows[0]?.pending,
      );
      const id = ScheduledTaskId.make("task:once");
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert({
          id,
          title: "Release notes",
          prompt: "Draft the release notes",
          enabled: true,
          schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
          projectId,
          threadId: ThreadId.make("thread:once"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* TestClock.adjust("2 minutes");
        yield* Deferred.await(watched);
        const [task] = (yield* service.list()).tasks;
        assert.equal(task?.lastRunStatus, "succeeded");
        assert.equal(yield* pendingCount, 1);
      }).pipe(Effect.provide(makeLayer("off")));

      yield* Ref.set(turn, status);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("1 minute");
        const tasks = (yield* service.list()).tasks;
        if (expected === "removed") assert.lengthOf(tasks, 0);
        else if (expected === "kept") {
          assert.lengthOf(tasks, 1);
          assert.equal(tasks[0]?.lastRunStatus, "succeeded");
        } else {
          assert.equal(tasks[0]?.lastRunStatus, "failed");
          assert.equal(tasks[0]?.lastRunError, "The run was cancelled.");
        }
        assert.equal(yield* pendingCount, 0);
      }).pipe(Effect.provide(makeLayer(first)));

      // A later start does not decide the finished turn again, whatever the setting says now.
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("1 minute");
        const tasks = (yield* service.list()).tasks;
        assert.lengthOf(tasks, expected === "removed" ? 0 : 1);
        if (expected === "kept") assert.equal(tasks[0]?.lastRunStatus, "succeeded");
        assert.equal(yield* pendingCount, 0);
        assert.lengthOf(yield* Ref.get(sent), 1);
      }).pipe(Effect.provide(makeLayer(later)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { accepted: true, setting: "on", expected: "removed" },
  { accepted: true, setting: "off", expected: "kept" },
  { accepted: false, setting: "on", expected: "resent" },
] as const)(
  "a restart after a send was accepted but before the run was recorded follows the turn when accepted is $accepted (delete setting $setting)",
  ({ accepted, setting, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const dispatching = yield* Deferred.make<void>();
      const makeLayer = () =>
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ deleteOneTimeTasksAfterSuccess: setting === "on" }),
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                // The first process stops right after the send, before markCompleted can run.
                sendToThread: (input) =>
                  Effect.gen(function* () {
                    if (accepted) yield* Ref.update(sent, (ids) => [...ids, input.messageId]);
                    yield* Deferred.succeed(dispatching, undefined);
                    return yield* Effect.never;
                  }),
                getThreadShell: () => Effect.succeed(threadShell(projectId)),
                getProjectThreadRecords: () =>
                  Effect.map(Ref.get(sent), (ids) => {
                    const runs = ids.map((userMessageId) => ({
                      id: "run:1",
                      status: "completed",
                      rootNodeId: "node:root",
                      userMessageId,
                    }));
                    return { runs, messages: [], turnItems: [] } as never;
                  }),
                getThreadEventSequence: () => Effect.succeed(0),
                streamStoredEventsFrom: () => Stream.never,
                waitForThread: (input) =>
                  Effect.succeed({
                    threadId: input.threadId,
                    run: { id: "run:1", status: "completed", rootNodeId: "node:root" },
                    timedOut: false,
                  } as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
      const id = ScheduledTaskId.make("task:accepted-send");
      // A killed process never closes its scope, so the interrupted run is not released.
      const killedProcess = yield* Scope.make();
      const first = yield* Layer.buildWithScope(makeLayer(), killedProcess);
      const crashed = Context.get(first, ScheduledTaskService.ScheduledTaskService);
      yield* crashed.upsert({
        id,
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("2 minutes");
      yield* Deferred.await(dispatching);
      const [running] = yield* sql<{ readonly status: string }>`
        SELECT last_run_status AS status FROM scheduled_tasks WHERE task_id = ${id}
      `;
      assert.equal(running?.status, "running");

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("1 minute");
        const [task] = (yield* service.list()).tasks;
        const pending = yield* sql<{ readonly pending: number }>`
          SELECT COUNT(*) AS pending FROM scheduled_tasks
          WHERE pending_outcome_message_id IS NOT NULL OR pending_outcome_thread_id IS NOT NULL
        `;
        // A one-time send the thread never accepted is sent again, so its new run holds the claim.
        assert.equal(pending[0]?.pending, expected === "resent" ? 1 : 0);
        if (expected === "removed") assert.isUndefined(task);
        else if (expected === "kept") {
          assert.equal(task?.lastRunStatus, "succeeded");
          assert.isNull(task?.lastRunError);
          assert.equal(task?.runCount, 1);
        } else {
          assert.equal(task?.lastRunStatus, "running");
          assert.equal(task?.runCount, 0);
        }
      }).pipe(Effect.provide(makeLayer()));
      yield* Scope.close(killedProcess, Exit.void);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const makeCrashHarness = Effect.fnUntraced(function* (options: { readonly acceptSend: boolean }) {
  const projectId = ProjectId.make("project:test");
  const sent = yield* Ref.make<ReadonlyArray<string>>([]);
  const launchedThreadIds = yield* Ref.make<ReadonlyArray<ThreadId | undefined>>([]);
  const dispatching = yield* Deferred.make<void>();
  const stall = (messageId: string, threadId?: ThreadId) =>
    Effect.gen(function* () {
      if (options.acceptSend) yield* Ref.update(sent, (ids) => [...ids, messageId]);
      yield* Ref.update(launchedThreadIds, (ids) => [...ids, threadId]);
      yield* Deferred.succeed(dispatching, undefined);
      return yield* Effect.never;
    });
  const makeLayer = () =>
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) => stall(input.initialMessage?.messageId ?? "", input.threadId),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => stall(input.messageId),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(Ref.get(sent), (ids) => {
                const runs = ids.map((userMessageId) => ({
                  id: "run:1",
                  status: "completed",
                  rootNodeId: "node:root",
                  userMessageId,
                }));
                return { runs, messages: [], turnItems: [] } as never;
              }),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
            waitForThread: (input) =>
              Effect.succeed({
                threadId: input.threadId,
                run: { id: "run:1", status: "completed", rootNodeId: "node:root" },
                timedOut: false,
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
  return { projectId, launchedThreadIds, dispatching, makeLayer };
});

it.effect(
  "a restart after a first launch was accepted binds the task to that thread and keeps the id it stored",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const { projectId, launchedThreadIds, dispatching, makeLayer } = yield* makeCrashHarness({
        acceptSend: true,
      });
      const id = ScheduledTaskId.make("task:accepted-first-launch");
      const killedProcess = yield* Scope.make();
      const first = yield* Layer.buildWithScope(makeLayer(), killedProcess);
      yield* Context.get(first, ScheduledTaskService.ScheduledTaskService).upsert({
        id,
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 600_000 },
        projectId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("11 minutes");
      yield* Deferred.await(dispatching);
      const [stored] = yield* sql<{ readonly thread_id: string | null }>`
        SELECT pending_outcome_thread_id AS thread_id FROM scheduled_tasks WHERE task_id = ${id}
      `;
      const [launchedWith] = yield* Ref.get(launchedThreadIds);
      assert.isString(stored?.thread_id);
      assert.equal(launchedWith, stored?.thread_id);

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const [task] = (yield* service.list()).tasks;
        assert.equal(task?.lastRunStatus, "succeeded");
        assert.equal(task?.threadId, stored?.thread_id);
      }).pipe(Effect.provide(makeLayer()));
      yield* Scope.close(killedProcess, Exit.void);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a clean stop before the send was accepted keeps the occurrence for the next start", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const { projectId, launchedThreadIds, dispatching, makeLayer } = yield* makeCrashHarness({
      acceptSend: false,
    });
    const id = ScheduledTaskId.make("task:stopped-before-accept");
    const process = yield* Scope.make();
    const first = yield* Layer.buildWithScope(makeLayer(), process);
    yield* Context.get(first, ScheduledTaskService.ScheduledTaskService).upsert({
      id,
      title: "Release notes",
      prompt: "Draft the release notes",
      enabled: true,
      schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
      projectId,
      threadId: ThreadId.make("thread:once"),
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    yield* TestClock.adjust("2 minutes");
    yield* Deferred.await(dispatching);
    // The stop interrupts the send; the saved occurrence stays for the next start.
    yield* Scope.close(process, Exit.void);
    const readRow = sql<{
      readonly status: string;
      readonly thread_id: string | null;
      readonly message_id: string | null;
    }>`
      SELECT last_run_status AS status, pending_outcome_thread_id AS thread_id,
             pending_outcome_message_id AS message_id
      FROM scheduled_tasks WHERE task_id = ${id}
    `;
    const [stopped] = yield* readRow;
    assert.equal(stopped?.status, "running");
    assert.equal(stopped?.thread_id, "thread:once");
    assert.isString(stopped?.message_id);

    yield* Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      // Sent again once, with the same message, and not watched as if it had been accepted.
      assert.equal((yield* Ref.get(launchedThreadIds)).length, 2);
      const [resent] = yield* readRow;
      assert.deepEqual(resent, stopped);
    }).pipe(Effect.provide(makeLayer()));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a non-Git project's worktree task runs at the root unless it selects tracked repositories",
  () =>
    Effect.gen(function* () {
      const strategies = yield* Ref.make<Array<unknown>>([]);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(true),
              resolveClientWorkspaceStrategy: () => Effect.succeed({ type: "root" }),
              launch: (input) =>
                Ref.update(strategies, (all) => [...all, input.workspaceStrategy]).pipe(
                  Effect.as({ threadId: ThreadId.make("thread:legacy"), resumed: false } as never),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-11-16T00:00:00.000Z";
      yield* insertRow(sql, { id: "task:legacy", next: null, enabled: 1, status: "never" }, now);
      yield* sql`UPDATE scheduled_tasks SET workspace_strategy_json = ${'{"type":"worktree","baseRef":"main","startFromOrigin":true}'} WHERE task_id = ${"task:legacy"}`;
      const tracked = {
        type: "worktree",
        baseRef: "main",
        startFromOrigin: true,
        repositories: [{ path: "/work/api" }],
      };
      yield* insertRow(sql, { id: "task:tracked", next: null, enabled: 1, status: "never" }, now);
      yield* sql`UPDATE scheduled_tasks SET workspace_strategy_json = ${JSON.stringify(tracked)} WHERE task_id = ${"task:tracked"}`;
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.runNow({ id: ScheduledTaskId.make("task:legacy") });
        yield* service.runNow({ id: ScheduledTaskId.make("task:tracked") });
        assert.deepEqual(yield* Ref.get(strategies), [{ type: "root" }, tracked]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { state: "departed", retarget: false, enabled: false },
  { state: "departing", retarget: false, enabled: true },
  { state: "departed", retarget: true, enabled: true },
] as const)(
  "a run refused because its thread is $state (retargeted mid-run: $retarget) leaves the task enabled: $enabled",
  (move) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:test");
      const sending = yield* Deferred.make<void>();
      const retargeted = yield* Deferred.make<void>();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
              sendToThread: (input) =>
                (move.retarget
                  ? Deferred.succeed(sending, undefined).pipe(
                      Effect.andThen(Deferred.await(retargeted)),
                    )
                  : Effect.void
                ).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new OrchestratorThreadMovedError({
                        commandId: input.commandId,
                        threadId: input.threadId,
                        label: "Work laptop",
                        state: move.state,
                      }),
                    ),
                  ),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:moved"),
          title: "Claim credits",
          prompt: "Claim the emailed credits",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: ThreadId.make("thread:moved"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* service.upsert(input);
        const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
        if (move.retarget) {
          yield* Deferred.await(sending);
          yield* service.upsert({ ...input, threadId: ThreadId.make("thread:here") });
          yield* Deferred.succeed(retargeted, undefined);
        }
        yield* Fiber.join(run);

        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.match(stored?.lastRunError ?? "", /Work laptop/);
        assert.equal(stored?.threadId, move.retarget ? "thread:here" : "thread:moved");
        assert.equal(stored?.enabled, move.enabled);
        assert.equal(stored?.nextRunAt === null, !move.enabled);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = ThreadId.make("thread:paused-during-lookup");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
            getThreadRecords: () =>
              Deferred.succeed(lookupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLookup)),
                Effect.as({ runs: [], providerThreads: [], messages: [] } as never),
              ),
            sendToThread: () => Ref.update(sends, (n) => n + 1).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              name === "scheduled-tasks"
                ? Effect.context<R>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                    ),
                  )
                : Effect.void,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      assert.isNotNull(work);
      yield* work!;
      yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      assert.isFalse(paused.task.enabled);
      assert.equal(paused.task.lastRunStatus, "never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Ref.get(sends), 0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.isFalse(after?.enabled);
      assert.equal(after?.lastRunStatus, "never");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a worktree task in a plain folder that holds tracked repositories keeps its worktree",
  () =>
    Effect.gen(function* () {
      const launched = yield* Ref.make<Array<{ readonly type: string }>>([]);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(true),
              childWorktreeRepositories: () =>
                Effect.succeed([{ path: "/work/web" }, { path: "/work/api" }]),
              resolveClientWorkspaceStrategy: (input) =>
                Effect.succeed(input.workspaceStrategy as never),
              launch: (input) =>
                Ref.update(launched, (all) => [...all, input.workspaceStrategy]).pipe(
                  Effect.as({
                    threadId: ThreadId.make("thread:plain-folder"),
                    resumed: false,
                  } as never),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:plain-folder"),
          title: "Nightly check",
          prompt: "Check the repositories.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:plain-folder"),
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.equal(task.workspaceStrategy.type, "worktree");
        yield* service.runNow({ id: task.id });
        assert.deepEqual(
          (yield* Ref.get(launched)).map((strategy) => strategy.type),
          ["worktree"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a save guard sees the stored gate script, and a refused save changes nothing", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (fields: { readonly gateScript?: string | null }, guarded = true) => {
        const input = {
          id: ScheduledTaskId.make("task:guarded"),
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 3_600_000 },
          projectId: ProjectId.make("project:test"),
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          ...fields,
        };
        return service
          .upsert(
            input,
            guarded ? (current) => !ScheduledTaskService.setsGateScript(current, input) : undefined,
          )
          .pipe(Effect.map(({ task }) => task.gateScript));
      };
      yield* save({ gateScript: "test -f a" }).pipe(Effect.flip);
      assert.lengthOf((yield* service.list()).tasks, 0);

      yield* save({ gateScript: "test -f a" }, false);
      yield* save({ gateScript: "test -f b" }).pipe(Effect.flip);
      assert.equal((yield* service.list()).tasks[0]?.gateScript, "test -f a");
      assert.equal(yield* save({ gateScript: "test -f a" }), "test -f a");
      assert.equal(yield* save({}), "test -f a");
      assert.isUndefined(yield* save({ gateScript: null }));
      yield* save({ gateScript: "test -f a" }).pipe(Effect.flip);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
