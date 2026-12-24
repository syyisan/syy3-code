import * as Scheduler from "../scheduling/Scheduler.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  type ScheduledTaskError,
  ScheduledTaskId,
  type ServerProviderUsageWindow,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { usageLimitRetryClaimExists } from "../orchestration-v2/usageLimitRetryOwnership.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ScheduledTaskUsageLimitWindows } from "./usageLimitRetry.ts";

const START = "2026-11-01T07:00:00.000Z";
const RESUMED_LIMIT_MESSAGE = "Claude API rate limit reached again.";
const LIMIT_MESSAGE = "Claude API rate limit reached. Try again later.";
const projectId = ProjectId.make("project:test");
const instanceId = ProviderInstanceId.make("codex");

type Outcome =
  | { readonly status: "completed" }
  | {
      readonly status: "failed";
      readonly class: "usage_limit" | "other";
      readonly resetAt?: string;
    };

const limited = (resetAt?: string): Outcome => ({
  status: "failed",
  class: "usage_limit",
  ...(resetAt === undefined ? {} : { resetAt }),
});

// Each dispatch gets the next scripted outcome; `settled` fires once the service has read it.
const runScript = <A, E, R>(
  outcomes: ReadonlyArray<Outcome>,
  options: {
    readonly settings?: Partial<ServerSettingsValue>;
    readonly windows?: ReadonlyArray<ServerProviderUsageWindow>;
    // The outcome is read only once `outcomeGate` opens, so a test can edit the task first.
    readonly holdOutcome?: boolean;
    readonly newThread?: boolean;
    // Bound sends from this attempt on are rejected (1-based).
    readonly rejectSendsFrom?: number;
    // Dispatches from this one on (1-based) are accepted by the thread but still report failure.
    readonly failAcceptedFrom?: number;
    // The webhook origin read that follows this bound send attempt (1-based) dies once.
    readonly breakOriginAfterSend?: number;
    // The broken origin read first deletes the task, as a delete during the run would.
    readonly deleteTaskAtBrokenOrigin?: true;
    // The thread takes this bound send attempt (1-based) just after its acceptance was last read.
    readonly lateAcceptOfSend?: number;
    // One-time tasks get a gate script, which exits with these codes in turn.
    readonly gateExits?: ReadonlyArray<number>;
    // The prompt joined this turn, which someone else's message started.
    readonly joinedTurn?: true;
  },
  body: (context: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly sends: Queue.Queue<string>;
    readonly settled: Queue.Queue<void>;
    readonly outcomeGate: Deferred.Deferred<void>;
    readonly archiveThread: Effect.Effect<void>;
    readonly sentCount: Ref.Ref<number>;
    readonly advanceTo: (iso: string) => Effect.Effect<void>;
    readonly flush: Effect.Effect<void>;
    /** The thread resumes its limited run itself; the returned effect ends that turn. */
    readonly resumeThread: (outcome: Outcome) => Effect.Effect<Effect.Effect<void>>;
    readonly createOnce: (runAt: string) => Effect.Effect<ScheduledTaskId, ScheduledTaskError>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(START));
    const sends = yield* Queue.unbounded<string>();
    const settled = yield* Queue.unbounded<void>();
    const outcomeGate = yield* Deferred.make<void>();
    const archived = yield* Ref.make(false);
    const originBroken = yield* Ref.make(false);
    const lateAcceptCommandId = yield* Ref.make<string | null>(null);
    const sql = yield* SqlClient.SqlClient;
    const sentCount = yield* Ref.make(0);
    const gateRuns = yield* Ref.make(0);
    const sendAttempts = yield* Ref.make(0);
    const lastMessage = yield* Ref.make("");
    const failsAccepted = (count: number) => count >= (options.failAcceptedFrom ?? Infinity);
    const outcomeFor = (count: number) => outcomes[count - 1] ?? { status: "completed" as const };
    const events = yield* PubSub.unbounded<unknown>();
    // The thread's own continuations, oldest first.
    const resumed = yield* Ref.make<
      ReadonlyArray<{ readonly outcome: Outcome; readonly ended: Deferred.Deferred<void> }>
    >([]);
    const resumedRuns = Effect.gen(function* () {
      return yield* Effect.forEach(yield* Ref.get(resumed), ({ outcome, ended }, index) =>
        Effect.map(Deferred.isDone(ended), (done) => ({
          ...runFor(1, `message:resumed:${index}`),
          id: `run:resumed:${index}`,
          ordinal: 100 + index,
          status: done ? outcome.status : "running",
          completedAt: done ? DateTime.makeUnsafe(START) : null,
          usageLimitContinuationOfRunId: index === 0 ? "run:1" : `run:resumed:${index - 1}`,
          outcome,
          ended,
        })),
      );
    });
    const resumeThread = Effect.fnUntraced(function* (outcome: Outcome) {
      const ended = yield* Deferred.make<void>();
      yield* Ref.update(resumed, (runs) => [...runs, { outcome, ended }]);
      const run = (yield* resumedRuns).at(-1)!;
      yield* PubSub.publish(events, { event: { type: "run.created", payload: run } });
      return Deferred.succeed(ended, undefined).pipe(Effect.asVoid);
    });
    const runFor = (count: number, userMessageId: string) => ({
      id: `run:${count}`,
      ordinal: count,
      requestedAt: DateTime.makeUnsafe(START),
      startedAt: DateTime.makeUnsafe(START),
      completedAt: DateTime.makeUnsafe(START),
      status: outcomeFor(count).status,
      rootNodeId: "node:root",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      userMessageId: options.joinedTurn ? "message:earlier" : userMessageId,
    });
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          ServerSettings.layerTest(options.settings ?? {}),
          Layer.succeed(
            ScheduledTaskService.ScheduledTaskWebhookOrigin,
            Ref.getAndSet(originBroken, false).pipe(
              Effect.flatMap((broken) =>
                broken
                  ? (options.deleteTaskAtBrokenOrigin === true
                      ? sql`DELETE FROM scheduled_tasks WHERE task_id = 'task:once'`.pipe(
                          Effect.orDie,
                        )
                      : Effect.void
                    ).pipe(Effect.andThen(Effect.die(new Error("origin unavailable"))))
                  : Effect.succeed({ relayHookBaseUrl: null }),
              ),
            ),
          ),
          Layer.succeed(ScheduledTaskUsageLimitWindows, () =>
            Effect.succeed(options.windows ?? []),
          ),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) => {
              const messageId = input.initialMessage?.messageId;
              if (messageId === undefined) throw new Error("Expected a scheduled message ID");
              return Ref.set(lastMessage, messageId).pipe(
                Effect.andThen(Ref.updateAndGet(sentCount, (count) => count + 1)),
                Effect.tap(() => Queue.offer(sends, messageId)),
                Effect.tap((count) =>
                  failsAccepted(count)
                    ? Effect.fail(
                        new ThreadLaunchService.ThreadLaunchError({
                          operation: "create-thread",
                          commandId: input.commandId,
                          projectId: input.projectId,
                          cause: new Error("projection read failed"),
                        }),
                      )
                    : Effect.void,
                ),
                Effect.map(
                  (count) => ({ threadId: ThreadId.make(`thread:new:${count}`) }) as never,
                ),
              );
            },
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Effect.gen(function* () {
                const attempt = yield* Ref.updateAndGet(sendAttempts, (count) => count + 1);
                if (attempt === options.breakOriginAfterSend) yield* Ref.set(originBroken, true);
                if (attempt === options.lateAcceptOfSend)
                  yield* Ref.set(lateAcceptCommandId, input.commandId);
                if (attempt >= (options.rejectSendsFrom ?? Infinity)) {
                  return yield* new ThreadManagementService.ThreadManagementThreadArchivedError({
                    threadId: input.threadId,
                  });
                }
                yield* Ref.set(lastMessage, input.messageId);
                const count = yield* Ref.updateAndGet(sentCount, (sent) => sent + 1);
                yield* Queue.offer(sends, input.messageId);
                if (failsAccepted(count)) {
                  return yield* new ThreadManagementService.ThreadManagementDurableRunProjectionError(
                    { threadId: input.threadId, messageId: input.messageId },
                  );
                }
                return {} as never;
              }),
            getThreadShell: () =>
              Ref.get(archived).pipe(
                Effect.map(
                  (isArchived) =>
                    ({
                      projectId,
                      runtimeMode: "full-access",
                      worktreePath: "/repo",
                      archivedAt: isArchived ? DateTime.makeUnsafe(START) : null,
                      deletedAt: null,
                    }) as never,
                ),
              ),
            getProjectThreadRecords: () =>
              Effect.gen(function* () {
                const count = yield* Ref.get(sentCount);
                const outcome = outcomeFor(count);
                const run = runFor(count, yield* Ref.get(lastMessage));
                const lateAccept = yield* Ref.getAndSet(lateAcceptCommandId, null);
                if (lateAccept !== null) {
                  // Committed right after this read, as the thread's own transaction would.
                  yield* sql`
                    INSERT INTO orchestration_command_receipts
                      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
                    VALUES (${lateAccept}, 'thread', 'thread:once', 'thread.send', ${START}, 1, 'accepted', NULL)
                  `.pipe(Effect.orDie);
                }
                const continuations = yield* resumedRuns;
                return {
                  runs: [run, ...continuations],
                  messages: options.joinedTurn
                    ? [{ id: yield* Ref.get(lastMessage), runId: run.id }]
                    : [],
                  turnItems: [
                    ...continuations.flatMap(({ id, rootNodeId, status, outcome }) =>
                      status === "failed" && outcome.status === "failed"
                        ? [
                            {
                              type: "error",
                              id: `error:${id}`,
                              status: "failed",
                              runId: id,
                              nodeId: rootNodeId,
                              ordinal: 1,
                              updatedAt: DateTime.makeUnsafe(START),
                              failure: {
                                class: outcome.class,
                                message: RESUMED_LIMIT_MESSAGE,
                                code: null,
                                retryable: null,
                                ...(outcome.resetAt === undefined
                                  ? {}
                                  : { resetAt: outcome.resetAt }),
                              },
                            },
                          ]
                        : [],
                    ),
                    ...(outcome.status === "failed"
                      ? [
                          ...(options.joinedTurn
                            ? [
                                {
                                  type: "user_message",
                                  status: "completed",
                                  runId: run.id,
                                  messageId: yield* Ref.get(lastMessage),
                                  inputIntent: "steer",
                                },
                              ]
                            : []),
                          {
                            type: "error",
                            id: `error:${count}`,
                            status: "failed",
                            runId: run.id,
                            nodeId: run.rootNodeId,
                            ordinal: 1,
                            updatedAt: DateTime.makeUnsafe(START),
                            failure: {
                              class: outcome.class,
                              message: LIMIT_MESSAGE,
                              code: null,
                              retryable: null,
                              ...(outcome.resetAt === undefined
                                ? {}
                                : { resetAt: outcome.resetAt }),
                            },
                          },
                        ]
                      : []),
                  ],
                } as never;
              }),
            awaitActiveSteerDelivery: () => Effect.void,
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.fromPubSub(events) as never,
            waitForThread: (input) =>
              Effect.gen(function* () {
                const continuation = (yield* resumedRuns).find(({ id }) => id === input.runId);
                if (continuation !== undefined) {
                  yield* Deferred.await(continuation.ended);
                  const run = (yield* resumedRuns).find(({ id }) => id === input.runId);
                  return { threadId: input.threadId, run, timedOut: false } as never;
                }
                if (options.holdOutcome === true) yield* Deferred.await(outcomeGate);
                const count = yield* Ref.get(sentCount);
                const run = runFor(count, yield* Ref.get(lastMessage));
                yield* Queue.offer(settled, undefined);
                return { threadId: input.threadId, run, timedOut: false } as never;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              Ref.getAndUpdate(gateRuns, (count) => count + 1).pipe(
                Effect.map(
                  (index) => ({ code: options.gateExits?.[index] ?? 1, timedOut: false }) as never,
                ),
              ),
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
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const advanceTo = (iso: string) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => TestClock.adjust(Math.max(Date.parse(iso) - now, 1))),
        );
      const createOnce = (runAt: string) =>
        service
          .upsert({
            id: ScheduledTaskId.make("task:once"),
            title: "Check the PR",
            prompt: "Merge the PR once CI is green",
            enabled: true,
            schedule: { type: "once", runAt },
            projectId,
            ...(options.newThread
              ? { threadMode: "new_thread" as const }
              : { threadId: ThreadId.make("thread:once") }),
            workspaceStrategy: { type: "root" },
            ...(options.gateExits === undefined ? {} : { gateScript: "test -f ready" }),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          })
          .pipe(Effect.map(({ task }) => task.id));
      return yield* body({
        service,
        sends,
        settled,
        outcomeGate,
        archiveThread: Ref.set(archived, true),
        sentCount,
        advanceTo,
        flush: TestClock.adjust("1 second"),
        resumeThread,
        createOnce,
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const only = (service: ScheduledTaskService.ScheduledTaskService["Service"]) =>
  service.list().pipe(
    Effect.map(({ tasks }) => {
      assert.lengthOf(tasks, 1);
      return tasks[0]!;
    }),
  );

it.effect(
  "a run that hits a usage limit with a reset time is postponed, then runs again then",
  () =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z"), { status: "completed" }],
      { settings: { deleteOneTimeTasksAfterSuccess: true } },
      ({ service, sends, settled, sentCount, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;

          const postponed = yield* only(service);
          assert.equal(postponed.lastRunStatus, "succeeded");
          assert.isNull(postponed.lastRunError);
          assert.deepStrictEqual(postponed.usageLimitDeferral, {
            retryAt: "2026-11-01T12:00:30.000Z",
            attempt: 0,
            message: LIMIT_MESSAGE,
          });
          assert.equal(postponed.nextRunAt, "2026-11-01T12:00:30.000Z");

          // A spent one-time task is deleted after success, but not while it waits for a retry.
          yield* advanceTo("2026-11-01T12:00:00.000Z");
          assert.equal(yield* Ref.get(sentCount), 1);
          assert.lengthOf((yield* service.list()).tasks, 1);

          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.equal(yield* Ref.get(sentCount), 2);
          assert.lengthOf((yield* service.list()).tasks, 0);
        }),
    ),
);

it.effect("without a reset time the retry is spaced further apart and stops at the limit", () =>
  runScript(
    Array.from({ length: 6 }, () => limited()),
    {},
    ({ service, sends, settled, sentCount, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;

        const delaysMinutes = [5, 10, 20, 40, 60];
        for (const [index, delay] of delaysMinutes.entries()) {
          const deferred = (yield* only(service)).usageLimitDeferral;
          assert.equal(deferred?.attempt, index + 1);
          // The failure was read at the dispatch, up to the 1 s flush ago.
          const untilRetry = Date.parse(deferred?.retryAt ?? "") - (yield* Clock.currentTimeMillis);
          assert.closeTo(untilRetry, delay * 60_000 - 500, 600);
          yield* advanceTo(deferred?.retryAt ?? "");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
        }

        const given_up = yield* only(service);
        assert.equal(yield* Ref.get(sentCount), 6);
        assert.equal(given_up.lastRunStatus, "failed");
        assert.equal(given_up.lastRunError, LIMIT_MESSAGE);
        assert.isUndefined(given_up.usageLimitDeferral);
        assert.isNull(given_up.nextRunAt);
        // The thread may still resume the turn, so the watch goes on; the next run starts afresh.
        assert.isUndefined(given_up.lastRunInProgress);
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`
            SELECT usage_limit_attempts AS attempts,
              pending_outcome_message_id IS NOT NULL AS watched
            FROM scheduled_tasks
          `,
          [{ attempts: 0, watched: 1 }],
        );
        // A day past the last chance to resume, nothing can continue it any more.
        yield* TestClock.adjust("25 hours");
        assert.deepStrictEqual(
          yield* sql`SELECT pending_outcome_message_id AS watched FROM scheduled_tasks`,
          [{ watched: null }],
        );
        assert.equal((yield* only(service)).lastRunError, LIMIT_MESSAGE);
      }),
  ),
);

it.effect("without a reset time in the failure, the cached exhausted window sets the retry", () =>
  runScript(
    [limited()],
    {
      windows: [
        {
          id: "session",
          kind: "session",
          label: "Session",
          usedPercent: 100,
          resetsAt: "2026-11-01T11:00:00.000Z",
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: "2026-11-05T00:00:00.000Z",
        },
      ],
    },
    ({ service, sends, settled, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;
        const postponed = yield* only(service);
        assert.deepStrictEqual(postponed.usageLimitDeferral, {
          retryAt: "2026-11-01T11:00:30.000Z",
          attempt: 0,
          message: LIMIT_MESSAGE,
        });
      }),
  ),
);

it.effect("only a usage-limit failure with a retry plan is postponed", () =>
  Effect.gen(function* () {
    yield* runScript(
      [{ status: "failed", class: "other" }],
      {},
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          const failed = yield* only(service);
          assert.equal(failed.lastRunStatus, "failed");
          assert.isUndefined(failed.usageLimitDeferral);
        }),
    );
    yield* runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      { settings: { autoResumeLimitedThreads: true } },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.equal(
            (yield* only(service)).usageLimitDeferral?.retryAt,
            "2026-11-01T12:00:30.000Z",
          );
        }),
    );
  }),
);

it.effect("a committed thread continuation prevents postponement", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    { settings: { autoResumeLimitedThreads: true }, holdOutcome: true },
    ({ service, sends, settled, outcomeGate, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);

        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run:continuation', 'thread:once', 2, 'codex', 'running', ${START},
            '{"usageLimitContinuationOfRunId":"run:1"}')`;
        yield* Deferred.succeed(outcomeGate, undefined);
        yield* Queue.take(settled);
        yield* flush;

        const task = yield* only(service);
        assert.isUndefined(task.usageLimitDeferral);
        assert.equal(task.lastRunStatus, "failed");
      }),
  ),
);

const hasScheduledClaim = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ claimed: number }>`
    SELECT ${usageLimitRetryClaimExists(sql, "scheduled-task", "thread:once", "run:1")} AS claimed
  `;
  return row?.claimed === 1;
});

it.effect.each([false, true])(
  "editing a postponed task releases its retry claim only when the schedule changes (changed: %s)",
  (changed) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      { settings: { autoResumeLimitedThreads: true } },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isTrue(yield* hasScheduledClaim);

          yield* createOnce(changed ? "2026-11-02T07:00:00.000Z" : "2026-11-01T07:01:00.000Z");

          assert.equal(yield* hasScheduledClaim, !changed);
          assert.equal((yield* only(service)).lastRunStatus, changed ? "failed" : "succeeded");
        }),
    ),
);

it.effect("cancelling a postponed run records the failure and stops the retry", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    {},
    ({ service, sends, settled, sentCount, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        const id = yield* createOnce("2026-11-01T07:01:00.000Z");
        const notWaiting = yield* Effect.flip(service.cancelUsageLimitRetry({ id }));
        assert.include(notWaiting.message, "not waiting");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;
        assert.isDefined((yield* only(service)).usageLimitDeferral);

        assert.isTrue(yield* hasScheduledClaim);
        const { task } = yield* service.cancelUsageLimitRetry({ id });
        assert.isFalse(yield* hasScheduledClaim);
        assert.equal(task.lastRunStatus, "failed");
        assert.equal(task.lastRunError, LIMIT_MESSAGE);
        assert.isUndefined(task.usageLimitDeferral);
        assert.isNull(task.nextRunAt);
        assert.deepStrictEqual(yield* only(service), task);

        yield* advanceTo("2026-11-01T13:00:00.000Z");
        assert.equal(yield* Ref.get(sentCount), 1);
      }),
  ),
);

it.effect("pausing a postponed task ends the wait as a failure", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    {},
    ({ service, sends, settled, sentCount, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        const id = yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;

        assert.isTrue(yield* hasScheduledClaim);
        const { task } = yield* service.setEnabled({ id, enabled: false });
        assert.isFalse(yield* hasScheduledClaim);
        assert.equal(task.lastRunStatus, "failed");
        assert.isUndefined(task.usageLimitDeferral);
        const stored = yield* only(service);
        assert.equal(stored.lastRunError, LIMIT_MESSAGE);
        assert.isUndefined(stored.usageLimitDeferral);
        assert.isNull(stored.nextRunAt);

        yield* advanceTo("2026-11-01T13:00:00.000Z");
        assert.equal(yield* Ref.get(sentCount), 1);
      }),
  ),
);

it.effect("a retry whose send fails hands the original run back to the thread", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    { settings: { autoResumeLimitedThreads: true }, rejectSendsFrom: 2 },
    ({ service, sends, settled, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;
        assert.isTrue(yield* hasScheduledClaim);

        yield* advanceTo("2026-11-01T12:00:31.000Z");
        yield* flush;
        const failed = yield* only(service);
        assert.equal(failed.lastRunStatus, "failed");
        assert.isUndefined(failed.usageLimitDeferral);
        assert.isFalse(yield* hasScheduledClaim);
      }),
  ),
);

it.effect.each([false, true])(
  "a retry the thread accepted keeps the original run claimed even if the send reports failure (new thread: %s)",
  (newThread) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      { settings: { autoResumeLimitedThreads: true }, newThread, failAcceptedFrom: 2 },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const claimed = sql<{ claimed: number }>`
            SELECT ${usageLimitRetryClaimExists(
              sql,
              "scheduled-task",
              newThread ? "thread:new:1" : "thread:once",
              "run:1",
            )} AS claimed
          `;
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.deepStrictEqual(yield* claimed, [{ claimed: 1 }]);

          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* Queue.take(sends);
          yield* flush;
          assert.equal((yield* only(service)).lastRunStatus, "failed");
          // The retry turn is already running, so the thread must not resume the run as well.
          assert.deepStrictEqual(yield* claimed, [{ claimed: 1 }]);
        }),
    ),
);

it.effect.each([false, true])(
  "a retry that fails before recording its outcome hands the run back only if the thread did not take it (accepted: %s)",
  (accepted) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      {
        settings: { autoResumeLimitedThreads: true },
        breakOriginAfterSend: 2,
        ...(accepted ? { failAcceptedFrom: 2 } : { rejectSendsFrom: 2 }),
      },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isTrue(yield* hasScheduledClaim);

          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* flush;
          const failed = yield* only(service);
          assert.equal(failed.lastRunStatus, "failed");
          assert.include(failed.lastRunError ?? "", "origin unavailable");
          assert.equal(yield* hasScheduledClaim, accepted);
        }),
    ),
);

it.effect(
  "a send the thread takes after its acceptance was read keeps the original run claimed",
  () =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      { settings: { autoResumeLimitedThreads: true }, rejectSendsFrom: 2, lateAcceptOfSend: 2 },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isTrue(yield* hasScheduledClaim);

          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* flush;
          assert.equal((yield* only(service)).lastRunStatus, "failed");
          // The retry turn is now running there, so the thread must not resume the run as well.
          assert.isTrue(yield* hasScheduledClaim);
        }),
    ),
);

it.effect.each([false, true])(
  "a task deleted during a retry that fails before recording hands the run back only if the thread did not take it (accepted: %s)",
  (accepted) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      {
        settings: { autoResumeLimitedThreads: true },
        breakOriginAfterSend: 2,
        deleteTaskAtBrokenOrigin: true,
        ...(accepted ? { failAcceptedFrom: 2 } : { rejectSendsFrom: 2 }),
      },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isTrue(yield* hasScheduledClaim);

          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* flush;
          assert.lengthOf((yield* service.list()).tasks, 0);
          assert.equal(yield* hasScheduledClaim, accepted);
        }),
    ),
);

it.effect.each(["edit", "pause"] as const)(
  "changing the task (%s) after a retry in a new thread keeps the original run claimed",
  (action) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z"), { status: "completed" }],
      { newThread: true, settings: { deleteOneTimeTasksAfterSuccess: false } },
      ({ service, sends, settled, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const claimed = sql<{ claimed: number }>`
            SELECT ${usageLimitRetryClaimExists(sql, "scheduled-task", "thread:new:1", "run:1")}
              AS claimed
          `;
          const id = yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isDefined((yield* only(service)).usageLimitDeferral);
          yield* advanceTo("2026-11-01T12:00:31.000Z");
          yield* Queue.take(sends);
          yield* Queue.take(settled);
          yield* flush;
          assert.isUndefined((yield* only(service)).usageLimitDeferral);
          assert.deepStrictEqual(yield* claimed, [{ claimed: 1 }]);

          if (action === "edit") yield* createOnce("2026-11-02T07:00:00.000Z");
          else yield* service.setEnabled({ id, enabled: false });

          assert.deepStrictEqual(yield* claimed, [{ claimed: 1 }]);
        }),
    ),
);

it.effect("a thread that cannot resume itself does not stop the postponement", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z"), { status: "completed" }],
    { settings: { autoResumeLimitedThreads: true } },
    ({ service, sends, settled, sentCount, advanceTo, flush, archiveThread, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* archiveThread;
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;
        assert.equal(
          (yield* only(service)).usageLimitDeferral?.retryAt,
          "2026-11-01T12:00:30.000Z",
        );

        yield* advanceTo("2026-11-01T12:00:31.000Z");
        yield* Queue.take(sends);
        assert.equal(yield* Ref.get(sentCount), 2);
      }),
  ),
);

it.effect("a postponement records its turn, so turning auto-resume on later cannot retry it", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    {},
    ({ service, sends, settled, advanceTo, createOnce }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* TestClock.adjust("1 second");
        assert.isDefined((yield* only(service)).usageLimitDeferral);
        const rows = yield* sql<{ thread_id: string; run_id: string }>`
          SELECT usage_limit_thread_id AS thread_id, usage_limit_run_id AS run_id FROM scheduled_tasks`;
        assert.deepStrictEqual(rows, [{ thread_id: "thread:once", run_id: "run:1" }]);
      }),
  ),
);

it.effect.each([false, true])(
  "a late usage limit respects schedule edits (changed: %s)",
  (changed) =>
    runScript(
      [limited("2026-11-01T12:00:00.000Z")],
      { holdOutcome: true },
      ({ service, sends, outcomeGate, settled, sentCount, advanceTo, flush, createOnce }) =>
        Effect.gen(function* () {
          const id = yield* createOnce("2026-11-01T07:01:00.000Z");
          yield* advanceTo("2026-11-01T07:01:00.000Z");
          yield* Queue.take(sends);
          yield* flush;

          yield* service.upsert({
            id,
            title: "Check the edited PR",
            prompt: "Merge the PR once CI is green",
            enabled: true,
            schedule: {
              type: "once",
              runAt: changed ? "2026-11-02T07:00:00.000Z" : "2026-11-01T07:01:00.000Z",
            },
            projectId,
            threadId: ThreadId.make("thread:once"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          yield* Deferred.succeed(outcomeGate, undefined);
          yield* Queue.take(settled);
          yield* flush;

          const edited = yield* only(service);
          assert.equal(edited.title, "Check the edited PR");
          if (changed) {
            assert.isUndefined(edited.usageLimitDeferral);
            assert.equal(edited.nextRunAt, "2026-11-02T07:00:00.000Z");
            yield* advanceTo("2026-11-01T12:30:00.000Z");
            assert.equal(yield* Ref.get(sentCount), 1);
          } else {
            assert.equal(edited.usageLimitDeferral?.retryAt, "2026-11-01T12:00:30.000Z");
          }
        }),
    ),
);

it.effect("a postponed run that passed its gate script does not check it again", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z"), { status: "completed" }],
    { gateExits: [0, 1] },
    ({ sends, settled, sentCount, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;

        yield* advanceTo("2026-11-01T12:00:31.000Z");
        yield* Queue.take(sends);
        assert.equal(yield* Ref.get(sentCount), 2);
      }),
  ),
);

it.effect("a usage limit in a turn the prompt only joined fails the run and claims nothing", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    { joinedTurn: true },
    ({ service, sends, settled, advanceTo, flush, createOnce }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;

        // The thread resumes its own turn, so the task must not send the prompt again.
        const task = yield* only(service);
        assert.equal(task.lastRunStatus, "failed");
        assert.equal(task.lastRunError, LIMIT_MESSAGE);
        assert.isUndefined(task.usageLimitDeferral);
        assert.isNull(task.nextRunAt);
      }),
  ),
);

it.effect("a limited turn the thread resumes itself reports how the resumed turn ends", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    { joinedTurn: true, settings: { deleteOneTimeTasksAfterSuccess: false } },
    ({ service, sends, settled, sentCount, advanceTo, flush, createOnce, resumeThread }) =>
      Effect.gen(function* () {
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* Queue.take(settled);
        yield* flush;
        const waiting = yield* only(service);
        assert.equal(waiting.lastRunStatus, "failed");
        assert.equal(waiting.lastRunError, LIMIT_MESSAGE);

        yield* advanceTo("2026-11-01T12:00:00.000Z");
        const endFirst = yield* resumeThread(limited("2026-11-01T17:00:00.000Z"));
        yield* flush;
        const running = yield* only(service);
        assert.equal(running.lastRunStatus, "succeeded");
        assert.isTrue(running.lastRunInProgress);

        // The thread owns this retry, so the task must not postpone it and send the prompt again.
        yield* endFirst;
        yield* flush;
        const limitedAgain = yield* only(service);
        assert.equal(limitedAgain.lastRunStatus, "failed");
        assert.equal(limitedAgain.lastRunError, RESUMED_LIMIT_MESSAGE);
        assert.isUndefined(limitedAgain.usageLimitDeferral);

        yield* advanceTo("2026-11-01T17:00:00.000Z");
        yield* yield* resumeThread({ status: "completed" });
        yield* flush;
        const done = yield* only(service);
        assert.equal(done.lastRunStatus, "succeeded");
        assert.isNull(done.lastRunError);
        assert.isUndefined(done.lastRunInProgress);
        assert.equal(yield* Ref.get(sentCount), 1);
      }),
  ),
);

// The task's own prompt could be postponed here, so only the thread's retry stops a second send.
it.effect("a turn the thread already resumed and that hit a limit again is not postponed", () =>
  runScript(
    [limited("2026-11-01T12:00:00.000Z")],
    {},
    ({ service, sends, sentCount, advanceTo, flush, createOnce, resumeThread }) =>
      Effect.gen(function* () {
        yield* yield* resumeThread(limited("2026-11-01T17:00:00.000Z"));
        yield* createOnce("2026-11-01T07:01:00.000Z");
        yield* advanceTo("2026-11-01T07:01:00.000Z");
        yield* Queue.take(sends);
        yield* flush;

        const task = yield* only(service);
        assert.equal(task.lastRunStatus, "failed");
        assert.equal(task.lastRunError, RESUMED_LIMIT_MESSAGE);
        assert.isUndefined(task.usageLimitDeferral);
        assert.isNull(task.nextRunAt);
        yield* advanceTo("2026-11-01T17:05:00.000Z");
        assert.equal(yield* Ref.get(sentCount), 1);
      }),
  ),
);
