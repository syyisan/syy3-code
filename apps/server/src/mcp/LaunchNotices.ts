import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";

const NOTICE_WAIT = Duration.hours(24);
/** A notice that expired while the server was down still gets one look at its run. */
const MIN_WAIT = Duration.minutes(1);
const REMOTE_WAIT_MS = 45_000;
const retryBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
  Schedule.upTo({ duration: NOTICE_WAIT }),
);

export interface LaunchNotice {
  readonly callerId: ThreadId;
  /** The linked environment the thread runs in; null when it runs here. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | null;
}

interface StoredNotice extends LaunchNotice {
  readonly expiresAt: string;
}

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run and the
 * work it delegated end. Pending notices are stored, so a restart waits for them again. A failed
 * read or write is retried until the notice expires; a refusal drops it.
 */
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    /** Stores the notice and starts waiting. Asking again for the same run sends no second message. */
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNotices") {}

const noticeKey = (notice: LaunchNotice) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.runId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Waits end with this service, before the services they read, so a shutdown keeps their rows.
  const waits = yield* Scope.Scope;

  const readCaller = (callerId: ThreadId) =>
    threads
      .getThreadShell(callerId)
      .pipe(
        Effect.map((caller) =>
          caller === null || caller.deletedAt !== null || caller.archivedAt !== null
            ? undefined
            : caller,
        ),
      );

  /** How the launch ended, or undefined when it outlasted the wait. */
  const awaitEnd = Effect.fn("LaunchNotices.awaitEnd")(function* (
    notice: StoredNotice,
    deadline: DateTime.Utc,
  ) {
    const remaining = DateTime.distance(yield* DateTime.now, deadline);
    if (!Duration.isPositive(remaining)) return undefined;
    const wait = {
      threadId: notice.threadId,
      runId: notice.runId,
      untilDelegatedWorkSettled: true,
    };
    const { environmentId } = notice;
    if (environmentId === null) {
      const result = yield* threads.waitForThread({
        ...wait,
        projectId: notice.projectId,
        timeoutMs: Duration.toMillis(remaining),
      });
      const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
      return run == null ? undefined : runOutcome(run);
    }
    const waitThere = Effect.gen(function* () {
      // Nobody left to wake: stop asking the other environment.
      const caller = yield* readCaller(notice.callerId);
      if (caller === undefined) return undefined;
      return yield* forwarding.waitForThread(
        {
          environmentId: hereId,
          requestNamespace: `launch-notice:${notice.callerId}`,
          thread: {
            threadId: notice.callerId,
            providerSessionId: `launch-notice:${notice.threadId}`,
            providerInstanceId: caller.providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        environmentId,
        { ...wait, timeoutMs: REMOTE_WAIT_MS },
      );
    });
    const result = yield* waitThere.pipe(
      Effect.repeat({
        while: (waited) => waited?.timedOut === true,
        schedule: Schedule.spaced("1 second"),
      }),
      // Every other code is a refusal no retry changes. This one is also how a machine that is
      // restarting or out of reach reads.
      Effect.retry({
        schedule: retryBackoff,
        while: (error) =>
          error._tag === "OrchestratorMcpFailure" && error.code === "orchestration_error",
      }),
      Effect.timeoutOption(remaining),
    );
    return Option.match(result, {
      onNone: () => undefined,
      onSome: (waited) => waited?.resultRun?.status ?? waited?.status,
    });
  });

  const deliver = Effect.fn("LaunchNotices.deliver")(function* (
    notice: StoredNotice,
    deadline: DateTime.Utc,
  ) {
    const { callerId } = notice;
    const afterSequence = yield* threads.getThreadEventSequence(callerId);
    if ((yield* readCaller(callerId)) === undefined) return;
    const closed = Stream.merge(
      threads.streamStoredEventsFrom({
        threadId: callerId,
        afterSequence,
        eventType: "thread.archived",
      }),
      threads.streamStoredEventsFrom({
        threadId: callerId,
        afterSequence,
        eventType: "thread.deleted",
      }),
    ).pipe(
      Stream.runHead,
      Effect.flatMap((event) => (Option.isSome(event) ? Effect.undefined : Effect.never)),
    );
    const status = yield* Effect.raceFirst(awaitEnd(notice, deadline), closed);
    if (status === undefined || (yield* readCaller(notice.callerId)) === undefined) return;
    const { environmentId, threadId } = notice;
    // Stable ids make a second delivery of the same notice a replay.
    const key = noticeKey(notice);
    const where = environmentId === null ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: notice.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${notice.link ?? threadId}, ended: ${status}. Read it with t3_thread_read threadId ${threadId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: threadId },
        threads: [{ threadId, ...(environmentId === null ? {} : { environmentId }) }],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const insert = (notice: StoredNotice) => sql`
    INSERT INTO launch_notices (
      notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id, link, expires_at
    ) VALUES (
      ${noticeKey(notice)}, ${notice.callerId}, ${notice.environmentId}, ${notice.threadId},
      ${notice.projectId}, ${notice.runId}, ${notice.link}, ${notice.expiresAt}
    )
    ON CONFLICT (notice_key) DO NOTHING
  `;

  const follow = Effect.fn("LaunchNotices.follow")(
    function* (notice: StoredNotice, retryInsert: boolean) {
      const now = yield* DateTime.now;
      const expires = DateTime.makeUnsafe(notice.expiresAt);
      const deadline = DateTime.isLessThan(now, expires)
        ? expires
        : DateTime.addDuration(now, MIN_WAIT);
      const delivery = deliver(notice, deadline).pipe(
        Effect.retry({
          schedule: retryBackoff,
          // A recorded rejection comes back as OrchestratorCommandPreviouslyRejectedError and ends this.
          while: (error) =>
            error._tag === "ThreadManagementProjectionLoadError" ||
            error._tag === "OrchestratorProjectionError" ||
            error._tag === "OrchestratorDispatchError" ||
            error._tag === "OrchestratorDomainEventStreamError"
              ? Effect.map(DateTime.now, DateTime.isLessThan(expires))
              : false,
        }),
      );
      if (!retryInsert) return yield* delivery;
      // Stop retrying the insert before removing the row once delivery ends.
      return yield* Effect.raceFirst(
        delivery,
        insert(notice).pipe(
          Effect.retry(retryBackoff),
          Effect.catch((cause) => Effect.logWarning("Saving a launch notice failed", { cause })),
          Effect.andThen(Effect.never),
        ),
      );
    },
    (effect, notice) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("A launch notice was dropped", {
                threadId: notice.threadId,
                cause,
              }),
        ),
        Effect.andThen(sql`DELETE FROM launch_notices WHERE notice_key = ${noticeKey(notice)}`),
        Effect.ignoreCause({ log: true }),
        withoutParentSpan,
        Effect.forkIn(waits),
        Effect.asVoid,
      ),
  );

  const watch: LaunchNotices["Service"]["watch"] = Effect.fn("LaunchNotices.watch")(
    function* (notice) {
      const expiresAt = DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, NOTICE_WAIT));
      const stored = { ...notice, expiresAt };
      const retryInsert = yield* insert(stored).pipe(
        Effect.as(false),
        Effect.catch((cause) =>
          Effect.logWarning("Saving a launch notice failed; retrying", { cause }).pipe(
            Effect.as(true),
          ),
        ),
      );
      yield* follow(stored, retryInsert);
    },
  );

  yield* forkParked(
    sql<StoredNotice>`
      SELECT caller_thread_id AS "callerId", environment_id AS "environmentId",
        thread_id AS "threadId", project_id AS "projectId", run_id AS "runId", link,
        expires_at AS "expiresAt"
      FROM launch_notices
    `.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Reading the pending launch notices failed; retrying", { cause }),
      ),
      Effect.retry(retryBackoff),
      Effect.flatMap((pending) =>
        Effect.forEach(pending, (notice) => follow(notice, false), { discard: true }),
      ),
      Effect.ignoreCause({ log: true }),
    ),
  );

  return LaunchNotices.of({ watch });
});

export const layer = Layer.effect(LaunchNotices, make);
