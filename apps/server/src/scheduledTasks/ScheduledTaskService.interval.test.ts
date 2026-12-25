import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

afterEach(() => vi.unstubAllEnvs());

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  Scheduler.layer,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
);
const serviceLayer = ScheduledTaskService.layer.pipe(Layer.provide(dependencies));
const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T06:30:00.000Z",
    everyMs: 60_000,
    expected: "2026-11-01T06:31:00.000Z",
  },
  {
    zone: "UTC",
    from: "2026-11-01T06:30:00.000Z",
    everyMs: 60_000,
    expected: "2026-11-01T06:31:00.000Z",
  },
  {
    zone: "Asia/Tokyo",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.merge(
      dependencies,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
      }),
    ),
  ),
);

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

const ONCE = { type: "once", runAt: "2026-11-01T08:00:00Z" } as const;
/** A next run that only the simulated concurrent write produces. */
const MOVED = "2030-01-01T00:00:00.000Z";

const onceInput = {
  ...input,
  commandId: "once-race",
  schedule: { type: "once", runAt: "2026-11-01T08:00:00Z" },
};

it.effect.each([
  { change: "a run completes", saved: ONCE, edited: ONCE, pause: false, expected: MOVED },
  {
    change: "a run completes during a padded-time edit",
    saved: { type: "fixed_time", timeOfDay: "9:00" },
    edited: { type: "fixed_time", timeOfDay: "09:00" },
    pause: false,
    expected: MOVED,
  },
  {
    change: "another client pauses the task",
    saved: ONCE,
    edited: ONCE,
    pause: true,
    expected: null,
  },
] as const)(
  "a title save keeps the stored next run and enabled state: $change",
  ({ saved, edited, pause, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      // The project check runs between the save's read and write, so it stands in for
      // a concurrent write in that gap.
      const writeMidSave = Layer.unwrap(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () =>
              sql`UPDATE scheduled_tasks SET next_run_at = ${pause ? null : MOVED}, enabled = ${pause ? 0 : 1}`.pipe(
                Effect.as(false),
                Effect.orDie,
              ),
          });
        }),
      );
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(Layer.merge(dependencies, writeMidSave)),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const worktree = { type: "worktree", baseRef: "main" };
        yield* service.upsert(
          yield* decodeInput({
            ...onceInput,
            schedule: saved,
            workspaceStrategy: { type: "root" },
          }),
        );
        const renamed = yield* service.upsert(
          yield* decodeInput({
            ...onceInput,
            schedule: edited,
            workspaceStrategy: worktree,
            title: "Renamed",
          }),
        );
        expect(renamed.task.title).toBe("Renamed");
        expect(renamed.task.enabled).toBe(!pause);
        expect(renamed.task.nextRunAt).toBe(expected);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);

it.effect("resuming a task uses the schedule another client saved meanwhile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    let saveHourly = false;
    // Resuming reads the webhook address, which stands in for a concurrent save at that point.
    const origin = Layer.succeed(
      ScheduledTaskService.ScheduledTaskWebhookOrigin,
      Effect.suspend(() =>
        saveHourly
          ? sql`UPDATE scheduled_tasks SET schedule_json = '{"type":"interval","everyMs":3600000}'`.pipe(
              Effect.orDie,
            )
          : Effect.void,
      ).pipe(Effect.as({ relayHookBaseUrl: null })),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          enabled: false,
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      saveHourly = true;
      const resumed = yield* service.setEnabled({ id: task.id, enabled: true });
      expect(resumed.task.schedule).toEqual({ type: "interval", everyMs: 3_600_000 });
      expect(resumed.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(serviceLayer.pipe(Layer.provide(origin))));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("keeps a one-time run after a restart interrupts an earlier manual run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const created = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* service.upsert(yield* decodeInput(onceInput));
    }).pipe(Effect.provide(serviceLayer));
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-11-01T07:59:00.000Z'`;

    yield* TestClock.setTime(Date.parse("2026-11-01T08:05:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const [task] = (yield* service.list()).tasks;
      expect(task?.id).toBe(created.task.id);
      expect(task?.lastRunStatus).toBe("failed");
      expect(task?.nextRunAt).toBe("2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("reports the stored task when the row was replaced during the run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    // The launch stands in for a delete and same-id recreate while the run is out.
    const replaceRowDuringLaunch = Layer.unwrap(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: () =>
            sql`UPDATE scheduled_tasks SET last_run_status = 'never', last_run_at = NULL, run_count = 0`.pipe(
              Effect.orDie,
              Effect.andThen(Effect.die("synthetic dispatch failure")),
            ),
        });
      }),
    );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(Layer.merge(dependencies, replaceRowDuringLaunch)),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(yield* decodeInput(onceInput));
      const ran = yield* service.runNow({ id: created.task.id });
      expect(ran.task.runCount).toBe(0);
      expect(ran.task.lastRunStatus).toBe("never");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("keeps an interval edited during Run now", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holdLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.die("synthetic dispatch failure")),
        ),
    });
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(Layer.merge(dependencies, holdLaunch)),
    );

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        schedule: { type: "interval", everyMs: 10 * 60_000 },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("10 seconds");
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      yield* TestClock.adjust("1 minute");
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        schedule: { type: "interval", everyMs: 4 * 60_000 },
      });
      expect(edited.task.nextRunAt).toBe("2026-07-01T12:05:10.000Z");

      yield* TestClock.adjust("2 minutes");
      yield* Deferred.succeed(release, undefined);
      const completed = yield* Fiber.join(manual);
      expect(completed.task.nextRunAt).toBe(edited.task.nextRunAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(edited.task.nextRunAt);

      // A regular manual run still starts a fresh interval when no schedule edit intervened.
      yield* TestClock.adjust("30 seconds");
      const again = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      expect((yield* Fiber.join(again)).task.nextRunAt).toBe("2026-07-01T12:07:40.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
          }),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: ({ cwd }) =>
              Queue.offer(gateCwds, cwd).pipe(
                Effect.andThen(Ref.get(gateExit)),
                Effect.map((code) => ({ code, timedOut: false }) as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* Fiber.join(skipped);
      expect(yield* Deferred.isDone(launched)).toBe(false);
      expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("never");

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { result: { code: 0, timedOut: true }, error: "timed out after 60 seconds" },
  {
    result: { code: 126, timedOut: false },
    error: "could not start: the shell exited with code 126",
  },
  {
    result: { code: 127, timedOut: false },
    error: "could not start: the shell exited with code 127",
  },
  {
    result: { code: 9009, timedOut: false },
    error: "could not start: the shell exited with code 9009",
    platform: "win32" as const,
  },
  { result: "missing" as const, error: "could not run" },
])("records a gate script that $error as a failed run", ({ result, error, platform = "linux" }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: ({ cwd, args }) =>
              result === "missing"
                ? Effect.fail(
                    new ProcessRunner.ProcessSpawnError({
                      command: "/bin/sh",
                      argumentCount: 1,
                      cwd,
                      cause: "ENOENT",
                    }),
                  )
                : Effect.succeed(
                    // Without being asked for ERRORLEVEL, cmd.exe answers 1.
                    (platform === "win32" && args[0] === "test -f ready"
                      ? { ...result, code: 1 }
                      : result) as never,
                  ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const failed = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "failed"),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      yield* Fiber.join(failed);
      const [task] = (yield* service.list()).tasks;
      expect(task?.lastRunError).toContain(error);
      // The launch never went out, and the schedule goes on.
      expect(task?.runCount).toBe(0);
      expect(task?.nextRunAt).toBe("2026-11-01T08:02:00.000Z");
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("Run now starts without the gate script, and a save that omits the script keeps it", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ProcessRunner.ProcessRunner)({ run: () => Effect.die("must not run") }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const schedule = { type: "interval", everyMs: 3_600_000 };
      const save = (fields: object) =>
        decodeInput({ ...input, schedule, ...fields }).pipe(Effect.flatMap(service.upsert));
      const { task } = yield* save({ gateScript: "exit 1" });
      const ran = yield* service.runNow({ id: task.id });
      expect(ran.task.runCount).toBe(1);

      const kept = yield* save({ id: task.id, title: "Renamed" });
      expect(kept.task).toMatchObject({ title: "Renamed", gateScript: "exit 1" });
      const cleared = yield* save({ id: task.id, gateScript: null });
      expect(cleared.task.gateScript).toBeUndefined();
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: "/project" },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: input.projectId,
                  runtimeMode: "full-access",
                  worktreePath,
                  deletedAt: null,
                  archivedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
            }),
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: ({ cwd }) =>
                cwd === "/cleaned-up"
                  ? Effect.fail(
                      new ProcessRunner.ProcessSpawnError({
                        command: "/bin/sh",
                        argumentCount: 2,
                        cwd,
                        cause: "ENOENT",
                      }),
                    )
                  : Queue.offer(gateCwds, cwd).pipe(
                      Effect.as({ code: 1, timedOut: false } as never),
                    ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        expect(yield* Queue.take(gateCwds)).toBe(expected);
      }).pipe(Effect.provide(gatedLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps a one-time task due when an edited-out gate skips the run", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (request) =>
              Ref.update(prompts, (all) => [...all, request.initialMessage?.text ?? ""]).pipe(
                Effect.andThen(Effect.die("synthetic")),
              ),
          }),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({ code: 1, timedOut: false } as never),
              ),
          }),
        ),
      ),
    );
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        gateScript: "test -f ready",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
        schedule: { type: "once", runAt: "2026-11-01T08:01:00.000Z" },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(started);
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        gateScript: null,
        prompt: "Updated",
      });
      expect(edited.task.nextRunAt).toBe(task.nextRunAt);
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Ref.get(prompts)).toEqual(["Updated"]);
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a gate that fails after the clock steps back does not reopen its slot", () =>
  Effect.gen(function* () {
    const slot = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const slotMs = DateTime.toEpochMillis(slot);
    yield* TestClock.setTime(slotMs - 60_000);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          // Capture the poll pass so the test drives the tick directly.
          Layer.mock(Scheduler.Scheduler)({
            register: (name, work) =>
              name !== "scheduled-tasks"
                ? Effect.void
                : Effect.context<Effect.Services<typeof work>>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                    ),
                  ),
          }),
          // The host clock drops to before the slot while the gate runs.
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              TestClock.setTime(slotMs - 30_000).pipe(
                Effect.as({ code: 1, timedOut: false } as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
        }),
      );
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.updatedAt !== task.updatedAt),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.setTime(slotMs + 142);
      yield* Effect.flatten(Ref.get(runDueWork));
      yield* Fiber.join(skipped);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(slot, { days: 1 }))),
      );
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const policyCeiling = (maxRuntimeMode: "auto-accept-edits") =>
  ManagedPolicy.layerTest({
    schemaVersion: 1,
    organization: "Example Corp",
    limits: { maxRuntimeMode },
  });

it.effect.each([
  { name: "an unbound task below it", task: "auto-accept-edits", thread: null, ceiling: false },
  { name: "a thread below it", task: "full-access", thread: "auto", ceiling: false },
  {
    name: "a thread above the policy's limit",
    task: "full-access",
    thread: "full-access",
    ceiling: true,
  },
] as const)("runs neither the gate script nor the agent for $name", (testCase) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          ...(testCase.ceiling ? [policyCeiling("auto-accept-edits")] : []),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                projectId: input.projectId,
                runtimeMode: testCase.thread,
                worktreePath: "/repo",
                deletedAt: null,
                archivedAt: null,
              } as never),
            getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
            sendToThread: () => Effect.die("must not send"),
          }),
          Layer.mock(ProcessRunner.ProcessRunner)({ run: () => Effect.die("must not run") }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          runtimeMode: testCase.task,
          ...(testCase.thread === null
            ? { workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" } }
            : { threadId: "thread-gated" }),
          gateScript: "./check.sh",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const failed = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "failed"),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      yield* Fiber.join(failed);
      const [task] = (yield* service.list()).tasks;
      expect(task?.lastRunError).toContain("Gate scripts run only in Full access.");
      expect(task?.runCount).toBe(0);
      expect(task?.nextRunAt).toBe("2026-11-01T08:02:00.000Z");
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("records a one-time task whose gate script did not pass as failed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () => Effect.succeed({ code: 3, timedOut: false } as never),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "exit 3",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "once", runAt: "2026-11-01T08:01:00.000Z" },
        }),
      );
      const settled = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt === null),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      yield* Fiber.join(settled);
      expect((yield* service.list()).tasks[0]).toMatchObject({
        lastRunStatus: "failed",
        lastRunError: "Gate script exited with code 3, so this one-time task did not run.",
        nextRunAt: null,
      });
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["pause", "delete"] as const)("%s stops a gate script that is running", (action) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "sleep 50",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(started);
      yield* action === "pause"
        ? service.setEnabled({ id: task.id, enabled: false })
        : service.delete({ id: task.id });
      yield* Deferred.await(stopped);
      const tasks = (yield* service.list()).tasks;
      if (action === "delete") expect(tasks).toEqual([]);
      else expect(tasks[0]).toMatchObject({ enabled: false, lastRunStatus: "never" });
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// Real processes: the gate's handles and environment are what these are about.
for (const { name, script } of [
  { name: "leaves a child holding its output", script: "sleep 30 & exit 0" },
  { name: "reads its input", script: "cat" },
  {
    name: "looks for variables the server inherited",
    script: 'test -z "$GIT_DIR$T3CODE_HOME$VITE_DEV_SERVER_URL$PORT$TMUX" && test "$KEPT" = yes',
  },
])
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    `passes a gate script that ${name}`,
    () =>
      Effect.gen(function* () {
        const inherited = {
          GIT_DIR: "/elsewhere/.git",
          T3CODE_HOME: "/elsewhere",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:1",
          PORT: "1",
          TMUX: "pane",
          KEPT: "yes",
        };
        for (const [name, value] of Object.entries(inherited)) vi.stubEnv(name, value);
        const launched = yield* Deferred.make<void>();
        const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const gatedLayer = ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              dependencies,
              Layer.mock(Scheduler.Scheduler)({
                register: (name, work) =>
                  name !== "scheduled-tasks"
                    ? Effect.void
                    : Effect.context<Effect.Services<typeof work>>().pipe(
                        Effect.flatMap((context) =>
                          Ref.set(
                            runDueWork,
                            work.pipe(Effect.provideContext(context), Effect.ignore),
                          ),
                        ),
                      ),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () =>
                  Deferred.succeed(launched, undefined).pipe(
                    Effect.andThen(Effect.die("synthetic")),
                  ),
              }),
              ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* service.upsert(
            yield* decodeInput({
              ...input,
              gateScript: script,
              workspaceStrategy: { type: "existing_worktree", worktreePath: "/" },
              schedule: { type: "interval", everyMs: 3_600_000 },
            }),
          );
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${now}`;
          yield* yield* Ref.get(runDueWork);
          yield* Deferred.await(launched).pipe(Effect.timeout("5 seconds"));
        }).pipe(Effect.provide(gatedLayer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

it("asks cmd.exe for ERRORLEVEL after a plain command, and leaves a combined line alone", () => {
  const asks = " && exit /b 0 & (if not errorlevel 1 if errorlevel 0 exit /b 1) & exit /b";
  for (const plain of ["gate.cmd", '"C:\\Program Files (x86)\\gate.exe" "a & b" > nul']) {
    expect(ScheduledTaskService.windowsGateScript(plain)).toBe(`${plain}${asks}`);
  }
  for (const combined of ["a || b", "git status | findstr .", "if exist a (b)", 'echo "a', "a ^"]) {
    expect(ScheduledTaskService.windowsGateScript(combined)).toBe(combined);
  }
});

it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "a Windows gate script keeps its exit code, and a missing command gives 9009",
  () =>
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const codes = yield* Effect.forEach(
        ["nosuch_command_zz", "cmd /c exit 5", "cmd /c exit 1", "ver"],
        (script) =>
          runner
            .run({
              command: "cmd.exe",
              args: [ScheduledTaskService.windowsGateScript(script)],
              shell: true,
              ignoreStdio: true,
            })
            .pipe(Effect.map(({ code }) => code)),
      );
      expect(codes).toEqual([9009, 5, 1, 0]);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)))),
);
