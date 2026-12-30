import {
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as KeepAwake from "./KeepAwake.ts";
import {
  ES_CONTINUOUS,
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  NativeBinding,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

const holdsAwake = Effect.map(KeepAwake.hasActiveWork, ({ active }) => active);
const usesProvider = Effect.map(KeepAwake.hasProviderWork, ({ active }) => active);

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("KeepAwake.inhibitorCommand", () => {
  it("runs PowerShell by its System32 path on Windows", () => {
    expect(
      KeepAwake.inhibitorCommand("win32", 1, false, { SYSTEMROOT: String.raw`D:\Windows` })
        ?.command,
    ).toBe(String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });
});

describe("holdWindowsSleepInhibitorNative", () => {
  const binding = (calls: Array<number>, result: (flags: number) => number) =>
    ({
      DataType: FfiRs.DataType,
      load: ({ paramsValue }: { readonly paramsValue: ReadonlyArray<number> }) => {
        calls.push(paramsValue[0]!);
        return result(paramsValue[0]!);
      },
    }) as unknown as typeof FfiRs;

  it.effect(
    "holds until interrupted, then clears it; a rejected hold falls back without clearing",
    () =>
      Effect.gen(function* () {
        const calls: Array<number> = [];
        const acquired = yield* Deferred.make<void>();
        const fiber = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(calls, () => {
              Deferred.doneUnsafe(acquired, Effect.void);
              return ES_CONTINUOUS;
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED, ES_CONTINUOUS]);

        const rejected: Array<number> = [];
        const held = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(rejected, () => 0),
          ),
        );
        expect(held).toBe(false);
        expect(rejected).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED]);
      }),
  );
});

it.effect("work that expires ends on its own unless a later read replaces it", () =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<Effect.Success<typeof KeepAwake.hasActiveWork>>();
    const wanted = yield* Queue.unbounded<boolean>();
    yield* KeepAwake.untilExpired(Stream.fromQueue(reads)).pipe(
      Stream.runForEach((active) => Queue.offer(wanted, active)),
      Effect.forkScoped,
    );
    yield* Queue.offer(reads, { active: true, until: 60_000 });
    expect(yield* Queue.take(wanted)).toBe(true);
    yield* TestClock.adjust("59 seconds");
    yield* Queue.offer(reads, { active: true, until: 120_000 });
    expect(yield* Queue.take(wanted)).toBe(true);
    yield* TestClock.adjust("60 seconds");
    expect(yield* Queue.size(wanted)).toBe(0);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(wanted)).toBe(false);
  }),
);

it.effect("an active run or background tasks still running keep the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertProviderThread = (id: string, pendingBackgroundTasks: ReadonlyArray<object>) =>
      sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          ${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at},
          ${JSON.stringify({ status: "idle", pendingBackgroundTasks })}
        )
      `;

    const insertRun = (status: string) =>
      sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${`run-${status}`}, 'thread-run', 1, 'claudeAgent', ${status}, ${at}, '{}')`;

    yield* insertRun("queued");
    expect(yield* holdsAwake).toBe(false);
    expect(yield* usesProvider).toBe(true);
    // A held message can sit for days, so it must not hold back provider updates.
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"queueHeld":true}'`;
    expect(yield* usesProvider).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"queueHeld":false}'`;
    expect(yield* usesProvider).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running'`;
    expect(yield* holdsAwake).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;

    yield* insertProviderThread("finished", []);
    // A background command the agent does not wait on is usually a dev server.
    yield* insertProviderThread("dev-server", [
      { kind: "command", taskId: "task-0", command: "vp run dev" },
    ]);
    expect(yield* holdsAwake).toBe(false);

    yield* insertProviderThread("awaited-command", [
      { kind: "command", taskId: "task-2", command: "sleep 240", awaited: true },
    ]);
    expect(yield* holdsAwake).toBe(true);
    yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'awaited-command'`;
    expect(yield* holdsAwake).toBe(false);

    // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES ('thread-deleted-owner', 'project-1', 'deleted', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, ${at}, '{}')`;
    yield* insertProviderThread("deleted-owner", [
      { kind: "subagent", taskId: "task-3", itemId: "item-3", runId: "run-3" },
    ]);
    expect(yield* holdsAwake).toBe(false);

    // Claude publishes a running Agent as a native subagent, with an empty task roster.
    yield* insertProviderThread("native", []);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES ('thread-native', 'project-1', 'native', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES ('agent', 'thread-native', 'parent', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
    expect(yield* holdsAwake).toBe(true);
    expect(yield* usesProvider).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = 'thread-native'`;
    expect(yield* holdsAwake).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'thread-native'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 'agent'`;
    expect(yield* holdsAwake).toBe(false);

    // The turn has ended (no run), but a Claude background subagent is still running.
    yield* insertProviderThread("background-agent", [
      {
        kind: "subagent",
        taskId: "task-1",
        itemId: "item-1",
        runId: "run-1",
        description: "Background agent",
      },
    ]);
    expect(yield* holdsAwake).toBe(true);
    expect(yield* usesProvider).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "pull request watches keep the machine awake only while checks run on a live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const insertThread = (
        id: string,
        watch: object | undefined,
        options: { source?: string; archived?: boolean; deleted?: boolean } = {},
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            ${options.archived ? at : null}, ${options.deleted ? at : null},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/web",
                  number: 7,
                  source: options.source ?? "manual",
                  ...(watch === undefined ? {} : { watch }),
                },
              ],
            })}
          )
        `;

      yield* insertThread("unwatched", undefined);
      yield* insertThread("waiting-on-review", { checksPending: false });
      yield* insertThread("archived", { checksPending: true }, { archived: true });
      yield* insertThread("deleted", { checksPending: true }, { deleted: true });
      yield* insertThread("dismissed", { checksPending: true }, { source: "stack-dismissed" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('not-json', 'project-1', 'not-json', 'codex', 'full-access', 'default',
        ${at}, ${at}, 'not json')`;
      expect(yield* holdsAwake).toBe(false);

      const startedAt = "1970-01-01T00:00:00.000Z";
      yield* insertThread("checks-unread", { startedAt });
      expect(yield* holdsAwake).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'checks-unread'`;

      yield* insertThread("checks-running", { startedAt, checksPending: true });
      expect(yield* holdsAwake).toBe(true);
      // A watched pull request runs no provider CLI, so it does not hold back provider updates.
      expect(yield* usesProvider).toBe(false);

      // Checks can stay pending for good, so a watch holds only for hours after it last moved.
      const limit = Duration.toMillis("6 hours");
      expect(yield* KeepAwake.hasActiveWork).toEqual({ active: true, until: limit });
      yield* TestClock.adjust("6 hours");
      expect(yield* KeepAwake.hasActiveWork).toEqual({ active: false, until: null });
      yield* insertThread("pushed", {
        startedAt,
        headMovedAt: "1970-01-01T01:00:00.000Z",
        checksPending: true,
      });
      expect(yield* KeepAwake.hasActiveWork).toEqual({
        active: true,
        until: limit + Duration.toMillis("1 hour"),
      });
      yield* TestClock.adjust("2 hours");
      expect(yield* holdsAwake).toBe(false);
      // A message to the thread starts a run, which counts from its end.
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES ('run-1', 'checks-running', 1, 'codex', 'completed',
        '1970-01-01T01:00:00.000Z', '1970-01-01T08:00:00.000Z', '{}')`;
      expect(yield* KeepAwake.hasActiveWork).toEqual({
        active: true,
        until: limit + Duration.toMillis("8 hours"),
      });

      // Someone reran finished checks on the host, with no push and no run.
      yield* TestClock.adjust("12 hours");
      expect(yield* holdsAwake).toBe(false);
      yield* insertThread("rerun", {
        startedAt,
        checksPending: true,
        checksPendingSince: "1970-01-01T19:00:00.000Z",
      });
      expect(yield* KeepAwake.hasActiveWork).toEqual({
        active: true,
        until: limit + Duration.toMillis("19 hours"),
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the work stream survives a large event and follows a background agent to its end", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-1");
    const streamFailed = yield* Deferred.make<void>();
    const signals = yield* Queue.unbounded<boolean>();
    yield* (yield* KeepAwake.activeWork(KeepAwake.hasActiveWork)).pipe(
      Stream.runForEach((busy) => Queue.offer(signals, busy)),
      Effect.provide(
        Logger.layer(
          [
            Logger.make(
              ({ logLevel }) =>
                logLevel === "Warn" && Deferred.doneUnsafe(streamFailed, Effect.void),
            ),
          ],
          { mergeWithExisting: false },
        ),
      ),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(signals)).toBe(false);

    // Over the live buffer's byte budget on its own.
    const [streaming] = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make("event:large-tool-output"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("tool:large"),
            type: "command_execution",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Large command",
            input: "x".repeat(9 * 1024 * 1024),
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ],
    });
    const runId = RunId.make("run-1");
    const [runCreated] = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make("event:run-created"),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("message-1"),
            rootNodeId: NodeId.make("node-1"),
            activeAttemptId: RunAttemptId.make("attempt-1"),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 1, 'codex', 'running', ${at}, '{}')
    `;
    yield* store.publishCommitted([streaming!, runCreated!]);

    const next = yield* Effect.raceFirst(
      Queue.take(signals),
      Deferred.await(streamFailed).pipe(Effect.as("stream failed" as const)),
    );
    expect(next).toBe(true);

    // The run ends with an agent still going: progress is not read again, its end is.
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${runId}`;
    const agentId = NodeId.make("agent-1");
    const publishAgent = (id: string, status: "running" | "completed") =>
      store
        .appendAgentEvents({
          events: [
            {
              id: EventId.make(`event:${id}`),
              type: "subagent.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: agentId,
                threadId,
                runId,
                parentNodeId: NodeId.make("node-1"),
                origin: "provider_native",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "",
                title: null,
                model: null,
                status,
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        })
        .pipe(Effect.flatMap(store.publishCommitted));
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${threadId}, 'project-1', 'agent', 'claudeAgent', 'full-access', 'default',
      ${at}, ${at}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES (${agentId}, ${threadId}, 'node-1', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
    yield* publishAgent("agent-started", "running");
    expect(yield* Queue.take(signals)).toBe(true);
    yield* publishAgent("agent-progress", "running");
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'
      WHERE subagent_id = ${agentId}`;
    yield* publishAgent("agent-ended", "completed");
    expect(yield* Queue.take(signals)).toBe(false);
    // A read for the progress note would have queued a second false before this.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'running'
      WHERE subagent_id = ${agentId}`;
    yield* publishAgent("agent-resumed", "running");
    expect(yield* Queue.take(signals)).toBe(true);
  }).pipe(
    Effect.provide(
      OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);
