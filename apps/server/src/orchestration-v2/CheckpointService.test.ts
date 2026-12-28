// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRefsTestkit from "./testkit/CheckpointRefsTestkit.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const layerEmptyWorkspaceFolders = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
  submodules: () => Effect.succeed([]),
});
const layerNoTrackedFolders = Layer.merge(NodeServices.layer, layerEmptyWorkspaceFolders);

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:capture-failure"),
        threadId: ThreadId.make("thread:capture-failure"),
        runId: RunId.make("run:capture-failure:1"),
        nodeId: NodeId.make("node:capture-failure:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:capture-failure"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/ignored",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
              layerNoTrackedFolders,
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect("a failed background preparation can retry only after a checkpoint succeeds", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    const prepare = Ref.update(attempts, (n) => n + 1).pipe(Effect.andThen(Effect.fail(timeout)));
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number) =>
        checkpoints.capture({
          scope,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      assert.strictEqual((yield* capture(2)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:slow-baseline"),
        threadId: ThreadId.make("thread:slow-baseline"),
        runId: RunId.make("run:slow-baseline:1"),
        nodeId: NodeId.make("node:slow-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:slow-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/slow",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
            layerNoTrackedFolders,
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureCheckpoint: ({ checkpointRef }) =>
                Effect.gen(function* () {
                  yield* Ref.update(snapshots, (count) => count + 1);
                  yield* Deferred.succeed(firstSnapshotStarted, undefined);
                  yield* Effect.sleep("10 seconds");
                  yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
        const postTurn = yield* checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstSnapshotStarted);
        const waitingBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 1 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");
        assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");

        for (const ordinalWithinScope of [2, 3]) {
          const slowBaseline = yield* checkpoints
            .captureBaseline({ scope, ordinalWithinScope })
            .pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(slowBaseline);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.isTrue(Cause.isTimeoutError(result.failure.cause));
          }
        }
        const backedOffBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 4 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* Fiber.join(backedOffBaseline))._tag, "Success");
        assert.strictEqual(yield* Ref.get(snapshots), 3);
        assert.strictEqual((yield* Ref.get(refs)).size, 1);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
  { label: "a copy slower than its budget", source: 2, calls: ["copy", "snapshot"] },
  // The message waits for this, so a thread's folder is saved at most once, for rewind.
  { label: "a copy in a thread", source: 2, copy: true, thread: true, calls: ["copy"] },
  { label: "one snapshot in a thread", thread: true, calls: ["snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:queue-gap"),
      threadId: ThreadId.make("thread:queue-gap"),
      runId: RunId.make("run:queue-gap:1"),
      nodeId: NodeId.make("node:queue-gap:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:queue-gap"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/queue-gap",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () =>
              record("copy").pipe(
                Effect.andThen(row.copy === undefined ? Effect.never : Effect.succeed(row.copy)),
              ),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope: 4,
          ...(row.source === undefined ? {} : { sourceOrdinalWithinScope: row.source }),
          ...(row.thread
            ? { thread: { projectId: ProjectId.make("project:queue-gap"), worktreePath: null } }
            : {}),
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:repositories"),
        threadId: ThreadId.make("thread:repositories"),
        runId: RunId.make("run:repositories:1"),
        nodeId: NodeId.make("node:repositories:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:repositories"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/wrapper",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("records a repository probe failure as an error checkpoint, not a missing one", () =>
  Effect.gen(function* () {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:probe-failure"),
      threadId: ThreadId.make("thread:probe-failure"),
      runId: RunId.make("run:probe-failure:1"),
      nodeId: NodeId.make("node:probe-failure:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:probe-failure"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/bad-config",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () =>
              Effect.fail(
                new VcsProcessExitError({
                  operation: "GitVcsDriver.detectRepository",
                  command: "git",
                  cwd: scope.cwd,
                  exitCode: 128,
                  detail: "fatal: bad config line 1 in file .git/config",
                }),
              ),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    const statuses = yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: 0,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });
      const turn = yield* checkpoints.capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      return { baseline: baseline.status, turn: turn.status };
    }).pipe(Effect.provide(layerTest));

    assert.deepEqual(statuses, { baseline: "error", turn: "error" });
  }),
);

it.effect("backs off only baseline retries after repeated workspace capture timeouts", () =>
  Effect.gen(function* () {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:slow-capture"),
      threadId: ThreadId.make("thread:slow-capture"),
      runId: RunId.make("run:slow-capture:1"),
      nodeId: NodeId.make("node:slow-capture:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:slow-capture"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/slow",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const timeout = new VcsProcessTimeoutError({
      operation: "GitVcsDriver.checkpoints.captureCheckpoint",
      command: "git",
      cwd: scope.cwd,
      timeoutMs: 30_000,
    });
    let attempts = 0;
    let healthy = false;
    let nonTimeoutFailure = false;
    const failure = new VcsProcessExitError({
      operation: "test.capture",
      command: "git",
      cwd: scope.cwd,
      exitCode: 128,
      detail: "capture failed",
    });
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            captureCheckpoint: () =>
              Effect.suspend(() => {
                attempts++;
                return healthy
                  ? Effect.succeed(null)
                  : Effect.fail(nonTimeoutFailure ? failure : timeout);
              }),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = { scope, ordinalWithinScope: 0 };
      const turn = {
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId,
        nodeId: scope.nodeId,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      };
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      assert.strictEqual((yield* checkpoints.capture(turn)).status, "error");
      assert.strictEqual(attempts, 2);

      const otherThread = { ...scope, id: CheckpointScopeId.make("checkpoint-scope:other") };
      const skipped = yield* Effect.result(
        checkpoints.captureBaseline({ scope: otherThread, ordinalWithinScope: 0 }),
      );
      assert.strictEqual(attempts, 2, "baseline retried a repeatedly timing-out workspace");
      assert.strictEqual(skipped._tag, "Success");

      yield* Effect.result(
        checkpoints.captureBaseline({
          scope: { ...otherThread, cwd: "/repo/other" },
          ordinalWithinScope: 0,
        }),
      );
      assert.strictEqual(attempts, 3, "another workspace must still attempt capture");

      const failedTurn = yield* checkpoints.capture(turn);
      assert.strictEqual(failedTurn.status, "error");
      assert.strictEqual(attempts, 4, "post-turn capture must not back off");

      yield* checkpoints.captureBaseline(baseline);
      assert.strictEqual(attempts, 4, "baseline retries must wait for post-turn recovery");
      healthy = true;
      assert.strictEqual((yield* checkpoints.capture(turn)).status, "ready");
      assert.strictEqual(attempts, 5);
      yield* checkpoints.captureBaseline(baseline);
      assert.strictEqual(attempts, 6, "a successful post-turn capture must clear backoff");

      healthy = false;
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      yield* checkpoints.captureBaseline(baseline);
      assert.strictEqual(attempts, 8);
      nonTimeoutFailure = true;
      assert.strictEqual((yield* checkpoints.capture(turn)).status, "error");
      nonTimeoutFailure = false;
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      assert.strictEqual(attempts, 10, "a non-timeout failure must clear backoff");
      healthy = true;
      yield* checkpoints.captureBaseline(baseline);
      healthy = false;
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      yield* Effect.result(checkpoints.captureBaseline(baseline));
      assert.strictEqual(attempts, 13, "a successful baseline must clear the timeout streak");
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("skips post-turn captures that waited out another capture's timeout in the folder", () =>
  Effect.gen(function* () {
    const scopeFor = (name: string): OrchestrationV2CheckpointScope => ({
      id: CheckpointScopeId.make(`checkpoint-scope:shared-folder:${name}`),
      threadId: ThreadId.make(`thread:shared-folder:${name}`),
      runId: RunId.make(`run:shared-folder:${name}:1`),
      nodeId: NodeId.make(`node:shared-folder:${name}:1`),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make(`provider-thread:shared-folder:${name}`),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo/shared",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    });
    const attempts = yield* Ref.make(0);
    // Outcomes for upcoming attempts; an attempt with none scripted times out.
    const script = yield* Ref.make<ReadonlyArray<"ready" | "timeout">>([]);
    const started = yield* Queue.unbounded<void>();
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            resolveCleanHead: () => Effect.succeed(null),
            captureCheckpoint: ({ cwd }) =>
              Effect.gen(function* () {
                yield* Ref.update(attempts, (count) => count + 1);
                yield* Queue.offer(started, undefined);
                yield* Effect.sleep("30 seconds");
                const [next = "timeout", ...rest] = yield* Ref.get(script);
                yield* Ref.set(script, rest);
                if (next === "ready") return null;
                return yield* new VcsProcessTimeoutError({
                  operation: "GitVcsDriver.checkpoints.captureCheckpoint",
                  command: "git",
                  cwd,
                  timeoutMs: 30_000,
                });
              }),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (scope: OrchestrationV2CheckpointScope) =>
        checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
      // A baseline's short budget running out says nothing about a post-turn capture.
      const baseline = yield* checkpoints
        .captureBaseline({ scope: scopeFor("baseline"), ordinalWithinScope: 0 })
        .pipe(Effect.result, Effect.forkChild);
      yield* Queue.take(started);
      const afterBaseline = yield* captureTurn(scopeFor("after-baseline"));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      yield* Queue.take(started);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(afterBaseline)).status, "error");
      assert.strictEqual(yield* Ref.get(attempts), 2);

      const first = yield* captureTurn(scopeFor("first"));
      yield* Queue.take(started);
      // After repeated timeouts a new thread's baseline skips without waiting on that capture.
      yield* checkpoints.captureBaseline({ scope: scopeFor("new-thread"), ordinalWithinScope: 0 });
      assert.strictEqual(yield* Ref.get(attempts), 3);
      // Other threads in the same folder finish their turns while the first capture hangs.
      const waiting = [
        yield* captureTurn(scopeFor("second")),
        yield* captureTurn(scopeFor("third")),
      ];
      const repository = scopeFor("repository");
      const repositoryWaiting = yield* checkpoints
        .captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope: 1,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
        })
        .pipe(Effect.forkChild);
      // A thread's root capture first materializes its baseline, which waits on the lock too.
      const root = scopeFor("root");
      const rootWaiting = yield* Effect.gen(function* () {
        const capturesBeforeLock = yield* checkpoints.capturesSoFar(root.cwd);
        yield* checkpoints.materializeBaselineCheckpoint({
          scope: root,
          ordinalWithinScope: 0,
          nodeId: root.nodeId!,
          capturedAt: root.createdAt,
        });
        return yield* checkpoints.capture({
          scope: root,
          ordinalWithinScope: 1,
          runId: root.runId!,
          nodeId: root.nodeId!,
          appRunOrdinal: 1,
          capturedAt: root.createdAt,
          capturesBeforeLock,
        });
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(first)).status, "error");
      // Room for every waiter to probe, so the count below is what fails without the fix.
      yield* TestClock.adjust("120 seconds");
      for (const fiber of waiting) {
        assert.strictEqual((yield* Fiber.join(fiber)).status, "error");
      }
      const repositoryCaptured = yield* Fiber.join(repositoryWaiting);
      assert.strictEqual(Option.getOrThrow(repositoryCaptured).checkpoint.status, "error");
      assert.strictEqual((yield* Fiber.join(rootWaiting)).status, "error");
      assert.strictEqual(yield* Ref.get(attempts), 3, "each waiter spent its own full timeout");

      // A capture that starts after the timeout still probes for recovery.
      const later = yield* captureTurn(scopeFor("later"));
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(later)).status, "error");
      assert.strictEqual(yield* Ref.get(attempts), 4);

      // A success ahead in the queue does not hide a timeout that follows it.
      yield* Ref.set(script, ["ready", "timeout"]);
      const recovered = yield* captureTurn(scopeFor("recovered"));
      const relapsed = yield* captureTurn(scopeFor("relapsed"));
      const queuedBehind = yield* captureTurn(scopeFor("queued-behind"));
      yield* TestClock.adjust("90 seconds");
      assert.deepEqual(
        [
          (yield* Fiber.join(recovered)).status,
          (yield* Fiber.join(relapsed)).status,
          (yield* Fiber.join(queuedBehind)).status,
        ],
        ["ready", "error", "error"],
      );
      assert.strictEqual(yield* Ref.get(attempts), 6, "the waiter probed after a later timeout");
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("keeps the pre-rewind snapshot of a folder a failed rewind could not put back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Putting a folder back creates it on the real disk.
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-kept-" });
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const targets = [first, second].map((cwd) => ({
      scope: { id: CheckpointScopeId.make(`checkpoint-scope:rewind:${path.basename(cwd)}`), cwd },
      checkpoint: {
        ordinalWithinScope: 1,
        ref: CheckpointRef.make(`refs/t3/test/rewind/${path.basename(cwd)}`),
        status: "ready" as const,
      },
    }));
    const failure = new VcsProcessTimeoutError({
      operation: "test.restore",
      command: "git",
      cwd: root,
      timeoutMs: 30000,
    });
    const preRewindRefs = new Map<string, string>();
    const captured: Array<{ readonly cwd: string; readonly ref: string }> = [];
    const existing = new Set<string>();
    const deleted: Array<{ readonly cwd: string; readonly ref: string }> = [];
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            hasCheckpointRef: (input) =>
              Effect.sync(
                () =>
                  targets.some((target) => target.checkpoint.ref === input.checkpointRef) ||
                  existing.has(input.checkpointRef),
              ),
            captureCheckpoint: (input) =>
              Effect.sync(() => {
                captured.push({ cwd: input.cwd, ref: input.checkpointRef });
                existing.add(input.checkpointRef);
                preRewindRefs.set(input.cwd, input.checkpointRef);
                return null;
              }),
            checkRestoreIndex: () => Effect.void,
            snapshotIndex: () => Effect.succeed(Effect.void),
            // The second folder's rewind fails, and then so does putting the first one back.
            restoreCheckpoint: (input) =>
              input.checkpointRef === targets[1]!.checkpoint.ref ||
              input.checkpointRef === preRewindRefs.get(first)
                ? Effect.fail(failure)
                : Effect.succeed(true),
            deleteCheckpointRefs: (input) =>
              Effect.sync(() => {
                for (const ref of input.checkpointRefs) {
                  existing.delete(ref);
                  deleted.push({ cwd: input.cwd, ref });
                }
              }),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const result = yield* Effect.result(
        checkpoints.restore({ targets, scopes: targets.map((target) => target.scope) }),
      );
      assert.strictEqual(result._tag, "Failure");
      assert.deepEqual(deleted, [{ cwd: second, ref: preRewindRefs.get(second)! }]);

      // A retry starts from a half-restored folder, so it leaves the kept snapshot as it is and
      // takes one of its own.
      const kept = preRewindRefs.get(first)!;
      yield* Effect.result(
        checkpoints.restore({ targets, scopes: targets.map((target) => target.scope) }),
      );
      assert.deepEqual(
        captured.map(({ cwd }) => cwd),
        [first, second, first, second],
      );
      assert.strictEqual(captured.filter(({ ref }) => ref === kept).length, 1);
      assert.isTrue(existing.has(kept));
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const layerRealGit = CheckpointService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      IdAllocator.layer,
      CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
      layerEmptyWorkspaceFolders,
      CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer)),
    ),
  ),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

interface RewindFolder {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cwd: string;
  readonly git: (args: ReadonlyArray<string>) => Effect.Effect<string>;
  readonly write: (file: string, contents: string) => Effect.Effect<void>;
}

it.effect.each<{
  readonly label: string;
  /** What the user has in the folder when they send the message. */
  readonly user: (
    folder: RewindFolder,
  ) => Effect.Effect<unknown, PlatformError.PlatformError, Scope.Scope>;
  /** What the agent does the moment the message reaches it. */
  readonly agent: (folder: RewindFolder) => Effect.Effect<unknown, PlatformError.PlatformError>;
  readonly kept: Readonly<Record<string, string>>;
}>([
  {
    label: "an agent that writes at once",
    user: ({ write }) =>
      Effect.andThen(write("file.txt", "my edit\n"), write("notes/new.txt", "my notes\n")),
    agent: ({ fs, path, cwd, write }) =>
      Effect.andThen(
        write("file.txt", "agent\n"),
        fs.remove(path.join(cwd, "notes"), { recursive: true }),
      ),
    kept: { "file.txt": "my edit\n", "notes/new.txt": "my notes\n" },
  },
  {
    label: "a staged ignored file in an index only Git can compare",
    user: ({ git, write }) =>
      Effect.gen(function* () {
        yield* write(".gitignore", "*.secret\n");
        yield* write("staged.secret", "my secret\n");
        yield* write("loose.secret", "never staged\n");
        yield* git(["add", "-f", ".gitignore", "staged.secret"]);
        yield* git(["update-index", "--index-version", "4"]);
      }),
    agent: ({ git, write }) =>
      Effect.andThen(write("staged.secret", "agent\n"), git(["add", "-f", "loose.secret"])),
    kept: { "staged.secret": "my secret\n", "loose.secret": "never staged\n" },
  },
  {
    label: "submodules, one with work inside and one not checked out",
    user: ({ fs, path, cwd, git, write }) =>
      Effect.gen(function* () {
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-sub-" });
        yield* git(["clone", "--quiet", cwd, source]);
        yield* git([
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          "--quiet",
          source,
          "sub",
        ]);
        yield* write("sub/file.txt", "my submodule edit\n");
        yield* write("sub/new.txt", "my submodule notes\n");
        yield* fs.makeDirectory(path.join(cwd, "empty"));
        yield* git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},empty`]);
        yield* git(["commit", "--quiet", "-m", "add submodules"]);
      }),
    agent: ({ write }) => write("file.txt", "agent\n"),
    kept: {
      "file.txt": "committed\n",
      "sub/file.txt": "my submodule edit\n",
      "sub/new.txt": "my submodule notes\n",
    },
  },
])("a rewind keeps the user's files with $label", (row) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }));
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args }).pipe(
        Effect.map((result) => result.stdout),
        Effect.orDie,
      );
    const write = (file: string, contents: string) =>
      fs
        .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, file), contents)), Effect.orDie);
    const folder: RewindFolder = { fs, path, cwd, git, write };
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "core.autocrlf", "false"]);
    yield* write("file.txt", "committed\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const nodeId = NodeId.make("node:rewind-kept");
    const scope = yield* checkpoints.prepareRootRunScope({
      threadId: ThreadId.make("thread:rewind-kept"),
      runId: RunId.make("run:rewind-kept"),
      rootNodeId: nodeId,
      providerThreadId: ProviderThreadId.make("provider-thread:rewind-kept"),
      cwd,
      createdAt: yield* DateTime.now,
    });
    yield* row.user(folder);
    // No earlier turn left a checkpoint, so this is the one a rewind goes back to.
    yield* checkpoints.captureBaseline({
      scope,
      ordinalWithinScope: 1,
      thread: { projectId: ProjectId.make("project:rewind-kept"), worktreePath: cwd },
    });
    const baseline = yield* checkpoints.materializeBaselineCheckpoint({
      scope,
      ordinalWithinScope: 1,
      nodeId,
      capturedAt: scope.createdAt,
    });
    yield* row.agent(folder);
    const reply = yield* checkpoints.capture({
      scope,
      runId: scope.runId,
      nodeId,
      ordinalWithinScope: 2,
      appRunOrdinal: 2,
      capturedAt: scope.createdAt,
    });
    assert.strictEqual(reply.status, "ready");
    yield* checkpoints.restore({
      targets: [
        {
          scope,
          checkpoint: {
            ordinalWithinScope: 1,
            ref: baseline.ref,
            status: "ready",
          },
        },
      ],
      scopes: [scope],
    });
    const found: Record<string, string> = {};
    for (const file of Object.keys(row.kept)) {
      found[file] = yield* fs
        .readFileString(path.join(cwd, file))
        .pipe(Effect.orElseSucceed(() => "gone"));
    }
    assert.deepEqual(found, row.kept);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

/** A folder with one checkpoint, and a second ref whose restore starts and then fails. */
const makeRewindFixture = Effect.fn("makeRewindFixture")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }));
  const driver = yield* GitVcsDriver.makeVcsDriverShape();
  const git = (
    args: ReadonlyArray<string>,
    input: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
  ) =>
    driver.execute({ operation: "test", cwd, args, ...input }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fs
      .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, file), contents)), Effect.orDie);
  const read = (file: string) =>
    fs.readFileString(path.join(cwd, file)).pipe(Effect.orElseSucceed(() => "gone"));
  yield* git(["init"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "core.autocrlf", "false"]);
  yield* write("file.txt", "committed\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);

  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const nodeId = NodeId.make(`node:${name}`);
  const scope = yield* checkpoints.prepareRootRunScope({
    threadId: ThreadId.make(`thread:${name}`),
    runId: RunId.make(`run:${name}`),
    rootNodeId: nodeId,
    providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
    cwd,
    createdAt: yield* DateTime.now,
  });
  const capture = Effect.fnUntraced(function* (ordinalWithinScope: number) {
    yield* checkpoints.captureBaseline({
      scope,
      ordinalWithinScope,
      thread: { projectId: ProjectId.make(`project:${name}`), worktreePath: cwd },
    });
    const { ref, status } = yield* checkpoints.materializeBaselineCheckpoint({
      scope,
      ordinalWithinScope,
      nodeId,
      capturedAt: scope.createdAt,
    });
    assert.strictEqual(status, "ready");
    return ref;
  });
  const baseline = yield* capture(1);
  const tree = yield* git(["mktree", "--missing"], {
    stdin: `100644 blob ${"1".repeat(40)}\tfile.txt\n`,
  });
  const broken = CheckpointRef.make("refs/t3/checkpoints/broken/1");
  yield* git([
    "update-ref",
    broken,
    yield* git(["commit-tree", tree, "-p", "HEAD", "-m", "broken"]),
  ]);
  const target = (ref: CheckpointRef) => ({
    scope,
    checkpoint: { ordinalWithinScope: 1, ref, status: "ready" as const },
  });
  return {
    fs,
    path,
    cwd,
    git,
    write,
    read,
    scope,
    capture,
    baseline,
    broken,
    target,
    preRewindRef: baseline.replace(/ordinal\/1$/, "pre-rewind"),
    restore: (ref: CheckpointRef) =>
      Effect.result(checkpoints.restore({ targets: [target(ref)], scopes: [scope] })),
    /** Every snapshot rewinds left, by name. */
    preRewindRefs: git(["for-each-ref", "--format=%(refname) %(objectname)"]).pipe(
      Effect.map((refs) => refs.split("\n").filter((ref) => ref.includes("/pre-rewind"))),
    ),
  };
});

it.effect("a failed rewind puts back work done since an earlier one left its snapshot", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("left-snapshot");
    yield* folder.write("file.txt", "before the earlier rewind\n");
    yield* folder.git(["update-ref", folder.preRewindRef, folder.baseline]);
    const left = yield* folder.preRewindRefs;
    assert.strictEqual(left.length, 1);
    yield* folder.write("file.txt", "staged later\n");
    yield* folder.git(["add", "file.txt"]);
    yield* folder.write("file.txt", "my later edit\n");
    yield* folder.write("new.txt", "my later file\n");

    assert.strictEqual((yield* folder.restore(folder.broken))._tag, "Failure");

    assert.strictEqual(yield* folder.read("file.txt"), "my later edit\n");
    assert.strictEqual(yield* folder.read("new.txt"), "my later file\n");
    assert.strictEqual(yield* folder.git(["show", ":file.txt"]), "staged later");
    // The earlier one can be the only copy of what it holds.
    assert.deepEqual(yield* folder.preRewindRefs, left);

    assert.strictEqual((yield* folder.restore(folder.baseline))._tag, "Success");
    assert.strictEqual(yield* folder.read("file.txt"), "committed\n");
    assert.strictEqual(yield* folder.read("new.txt"), "gone");
    assert.deepEqual(yield* folder.preRewindRefs, left);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind keeps what was staged and flagged on the files it leaves as they were", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("kept-index");
    const { git, write, read } = folder;
    const odd = "sub/\u65e5\u672c x.txt";
    const committed = [
      odd,
      "partly.txt",
      "removed.txt",
      "untracked.txt",
      "assumed.txt",
      "skipped.txt",
      "both.txt",
      "restaged.txt",
      "agent-removed.txt",
      "agent-staged.txt",
    ];
    for (const file of committed) yield* write(file, "committed\n");
    yield* write(".gitignore", "*.secret\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "files"]);

    yield* write(odd, "staged\n");
    yield* write("partly.txt", "staged\n");
    yield* write("added.txt", "added\n");
    yield* write("forced.secret", "forced\n");
    yield* write("restaged.txt", "staged\n");
    yield* git(["add", "."]);
    yield* git(["add", "-f", "forced.secret"]);
    yield* git(["rm", "--quiet", "removed.txt"]);
    yield* git(["rm", "--quiet", "--cached", "untracked.txt"]);
    yield* write("partly.txt", "not staged\n");
    yield* write("intended.txt", "intended\n");
    yield* git(["add", "-N", "intended.txt"]);
    yield* git(["update-index", "--assume-unchanged", "assumed.txt", "both.txt"]);
    yield* git(["update-index", "--skip-worktree", "skipped.txt", "both.txt"]);
    for (const file of ["assumed.txt", "skipped.txt", "both.txt"]) yield* write(file, "local\n");
    const checkpoint = yield* folder.capture(2);
    const status = yield* git(["status", "--porcelain", "--", ":!intended.txt"]);
    const flags = yield* git(["ls-files", "-v", "assumed.txt", "skipped.txt", "both.txt"]);
    assert.strictEqual(flags, "h assumed.txt\ns both.txt\nS skipped.txt");

    for (let turn = 1; turn <= 2; turn++) {
      yield* write("restaged.txt", "agent\n");
      yield* write("assumed.txt", "agent\n");
      yield* write("skipped.txt", "agent\n");
      yield* write("agent-staged.txt", "agent\n");
      yield* write("agent-new.txt", "agent\n");
      yield* git(["add", "agent-staged.txt", "agent-new.txt"]);
      yield* git(["rm", "--quiet", "agent-removed.txt"]);

      assert.strictEqual((yield* folder.restore(checkpoint))._tag, "Success");

      assert.strictEqual(yield* git(["status", "--porcelain", "--", ":!intended.txt"]), status);
      assert.strictEqual(
        yield* git(["ls-files", "-v", "assumed.txt", "skipped.txt", "both.txt"]),
        flags,
      );
      assert.strictEqual(yield* git(["show", ":partly.txt"]), "staged");
      assert.strictEqual(yield* read("partly.txt"), "not staged\n");
      assert.strictEqual(yield* read("restaged.txt"), "staged\n");
      assert.strictEqual(yield* read("intended.txt"), "intended\n");
      assert.strictEqual(yield* read("agent-new.txt"), "gone");
      for (const file of ["assumed.txt", "skipped.txt", "both.txt"]) {
        assert.strictEqual(yield* read(file), "local\n");
      }
    }

    // Only the agent's version was staged, so nothing says what the user had staged before it.
    yield* write("partly.txt", "agent\n");
    yield* git(["add", "partly.txt"]);
    assert.strictEqual((yield* folder.restore(checkpoint))._tag, "Success");
    assert.strictEqual(yield* git(["show", ":partly.txt"]), "committed");
    assert.strictEqual(yield* read("partly.txt"), "not staged\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind keeps a staged file outside a sparse checkout excluded", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("kept-index-sparse");
    const { git, write } = folder;
    for (const file of ["in/file.txt", "out/staged.txt", "out/same.txt", "out/日本.txt"]) {
      yield* write(file, "committed\n");
    }
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "folders"]);
    for (const file of ["out/staged.txt", "out/日本.txt"]) yield* write(file, "staged\n");
    yield* git(["add", "."]);
    yield* git(["sparse-checkout", "set", "--cone", "in"]);
    const checkpoint = yield* folder.capture(2);
    const state = Effect.all([
      git(["-c", "core.quotePath=false", "ls-files", "-v", "in", "out"]),
      git(["-c", "core.quotePath=false", "status", "--porcelain"]),
      git(["show", ":out/staged.txt"]),
    ]);
    const before = yield* state;
    assert.deepEqual(before, [
      "H in/file.txt\nS out/same.txt\nS out/staged.txt\nS out/日本.txt",
      "M  out/staged.txt\nM  out/日本.txt",
      "staged",
    ]);

    yield* write("in/file.txt", "agent\n");
    assert.strictEqual((yield* folder.restore(checkpoint))._tag, "Success");

    assert.deepEqual(yield* state, before);
    assert.strictEqual(yield* folder.read("in/file.txt"), "committed\n");
    assert.strictEqual(yield* folder.read("out/staged.txt"), "gone");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind of a folder inside a repository keeps its staging and flags", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("kept-index-nested");
    const { cwd, git, write, path } = folder;
    for (const file of ["mine/staged.txt", "mine/flagged.txt", "other/staged.txt"]) {
      yield* write(file, "committed\n");
    }
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "folders"]);
    for (const file of ["mine/staged.txt", "other/staged.txt"]) yield* write(file, "staged\n");
    yield* git(["add", "."]);
    yield* git(["update-index", "--assume-unchanged", "mine/flagged.txt"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const mine = path.join(cwd, "mine");
    const ref = (name: string) => CheckpointRef.make(`refs/t3/test/kept-index/${name}`);
    yield* driver.checkpoints.captureCheckpoint({ cwd: mine, checkpointRef: ref("1") });
    yield* write("mine/new.txt", "agent\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: mine, checkpointRef: ref("now") });
    yield* driver.checkpoints.restoreCheckpoint({
      cwd: mine,
      checkpointRef: ref("1"),
      recoverableFrom: [ref("now")],
      keepIgnoreRulesOf: ref("now"),
    });
    assert.strictEqual(
      yield* git(["diff", "--cached", "--name-only"]),
      "mine/staged.txt\nother/staged.txt",
    );
    assert.strictEqual(yield* git(["ls-files", "-v", "mine/flagged.txt"]), "h mine/flagged.txt");
    assert.strictEqual(yield* folder.read("mine/new.txt"), "gone");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("rewinds that keep leaving snapshots keep the first and replace the oldest other", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("full-snapshots");
    const tree = yield* folder.git(["rev-parse", "HEAD^{tree}"]);
    const names = Array.from({ length: CheckpointService.PRE_REWIND_REF_LIMIT }, (_, index) =>
      index === 0 ? folder.preRewindRef : `${folder.preRewindRef}-${index + 1}`,
    );
    for (const [index, name] of names.entries()) {
      // The first is the oldest of all, and the third the oldest of the others.
      const at = index === 0 ? 1_000_000 : index === 2 ? 2_000_000 : 3_000_000 + index;
      const commit = yield* folder.git(["commit-tree", tree, "-m", name], {
        env: { GIT_COMMITTER_DATE: `@${at} +0000` },
      });
      yield* folder.git(["update-ref", name, commit]);
    }
    const left = yield* folder.preRewindRefs;
    yield* folder.write("file.txt", "my later edit\n");

    assert.strictEqual((yield* folder.restore(folder.broken))._tag, "Failure");

    assert.strictEqual(yield* folder.read("file.txt"), "my later edit\n");
    assert.deepEqual(
      yield* folder.preRewindRefs,
      left.filter((ref) => !ref.startsWith(`${names[2]} `)),
    );
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.live(
  "a rewind that cannot delete its snapshot says so, and the next one still keeps work",
  () => {
    const messages: Array<string> = [];
    const logger = Logger.make(({ message }) => void messages.push(String(message)));
    return Effect.gen(function* () {
      const folder = yield* makeRewindFixture("locked-refs");
      yield* folder.git(["config", "core.packedRefsTimeout", "0"]);
      yield* folder.write("file.txt", "agent\n");
      yield* folder.write(".git/packed-refs.lock", "");
      assert.strictEqual((yield* folder.restore(folder.baseline))._tag, "Success");
      assert.strictEqual(yield* folder.read("file.txt"), "committed\n");
      assert.strictEqual((yield* folder.preRewindRefs).length, 1);
      assert.isTrue(
        messages.some((message) => message.includes("Could not delete a checkpoint ref")),
      );
      yield* folder.fs.remove(folder.path.join(folder.cwd, ".git/packed-refs.lock"));

      yield* folder.write("file.txt", "my later edit\n");
      yield* folder.write("new.txt", "my later file\n");
      assert.strictEqual((yield* folder.restore(folder.broken))._tag, "Failure");
      assert.strictEqual(yield* folder.read("file.txt"), "my later edit\n");
      assert.strictEqual(yield* folder.read("new.txt"), "my later file\n");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerRealGit, Logger.layer([logger]))));
  },
);

it.live("a rewind deletes its snapshot once another Git command lets go of the refs", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("busy-refs");
    yield* folder.git(["config", "core.packedRefsTimeout", "0"]);
    const lock = folder.path.join(folder.cwd, ".git/packed-refs.lock");
    // The lock goes as soon as it has refused the first try.
    const refused = yield* Deferred.make<void>();
    const spawned = yield* VcsProcess.VcsProcess;
    const layerWatched = Layer.succeed(
      VcsProcess.VcsProcess,
      VcsProcess.VcsProcess.of({
        ...spawned,
        run: (input) =>
          spawned
            .run(input)
            .pipe(
              Effect.tapError(() =>
                input.args.includes("-d") && input.args.includes("update-ref")
                  ? folder.fs
                      .remove(lock, { force: true })
                      .pipe(Effect.orDie, Effect.andThen(Deferred.succeed(refused, undefined)))
                  : Effect.void,
              ),
            ),
      }),
    );
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(layerWatched));
    yield* folder.git(["update-ref", folder.preRewindRef, "HEAD"]);
    yield* folder.write(".git/packed-refs.lock", "");
    yield* driver.checkpoints.deleteCheckpointRefs({
      cwd: folder.cwd,
      checkpointRefs: [CheckpointRef.make(folder.preRewindRef)],
    });
    yield* Deferred.await(refused);
    assert.deepEqual(yield* folder.preRewindRefs, []);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
// Windows cannot hold a quote in a name; elsewhere it makes Git print the path escaped.
const ODD_FOLDER = windowsHost ? "\u65e5\u672c x" : '\u65e5\u672c "x';

it.effect.skipIf(windowsHost || process.getuid?.() === 0)(
  "a rewind keeps untracked files its snapshot could not read, whatever their names",
  () =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("unreadable");
      const locked = [
        "locked.txt",
        " spaces and [x]*?!.txt",
        "-dash",
        "#hash",
        'deep/\u65e5\u672c/"quoted"\\back.txt',
        "deep/new\nline",
      ];
      for (const file of locked) {
        yield* folder.write(file, `only copy of ${file}`);
        yield* folder.fs.chmod(folder.path.join(folder.cwd, file), 0);
      }
      const ref = yield* folder.capture(2);
      const readable = Effect.forEach(locked, (file) =>
        folder.fs
          .chmod(folder.path.join(folder.cwd, file), 0o600)
          .pipe(Effect.ignore, Effect.andThen(folder.read(file))),
      );
      const relock = Effect.forEach(locked, (file) =>
        folder.fs.chmod(folder.path.join(folder.cwd, file), 0),
      );
      const contents = locked.map((file) => `only copy of ${file}`);
      yield* folder.write("file.txt", "agent\n");
      yield* folder.write("deep/agent.txt", "made in the turn\n");
      yield* folder.write("agent/only.txt", "made in the turn\n");

      assert.strictEqual((yield* folder.restore(folder.broken))._tag, "Failure");
      assert.strictEqual(yield* folder.read("deep/agent.txt"), "made in the turn\n");
      assert.deepEqual(yield* readable, contents);
      yield* relock;

      assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
      assert.strictEqual(yield* folder.read("file.txt"), "committed\n");
      // What the turn made goes, also beside a file that stays.
      assert.strictEqual(yield* folder.read("deep/agent.txt"), "gone");
      assert.isFalse(yield* folder.fs.exists(folder.path.join(folder.cwd, "agent")));
      assert.deepEqual(yield* readable, contents);
      // Protecting them stages nothing.
      assert.strictEqual(yield* folder.git(["diff", "--cached", "--name-only"]), "");
      const leftovers = yield* folder.fs.readDirectory(folder.path.join(folder.cwd, ".git"));
      assert.isFalse(leftovers.some((entry) => entry.startsWith("t3code-rewind-index-")));
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

/** What a checkpoint of the folder would hold. */
const checkpointPaths = (folder: { readonly git: RewindFolder["git"] }, ref: string) =>
  folder
    .git(["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref])
    .pipe(Effect.map((paths) => paths.split("\n")));

it.effect.each<{
  readonly label: string;
  /** Before the checkpoint, and then in the turn. Null deletes the file. */
  readonly before: Record<string, string>;
  readonly turn: Record<string, string | null>;
  readonly kept: string;
  /** `.gitignore`s after the rewind. */
  readonly rules: Record<string, string>;
}>([
  {
    label: "added",
    before: {},
    turn: { ".gitignore": "node_modules/\n" },
    kept: "node_modules/a/index.js",
    rules: { ".gitignore": "node_modules/\n" },
  },
  {
    label: "changed",
    before: { ".gitignore": "*.log\n" },
    turn: { ".gitignore": "*.log\n.env\n" },
    kept: ".env",
    rules: { ".gitignore": "*.log\n.env\n" },
  },
  {
    label: "deleted",
    before: { ".gitignore": "*.env\n", "app/.gitignore": "!keep.env\n" },
    turn: { "app/.gitignore": null },
    kept: "app/keep.env",
    rules: { ".gitignore": "*.env\n", "app/.gitignore": "gone" },
  },
  {
    label: "added in a subfolder beside unrelated ones",
    before: { "other/.gitignore": "old\n" },
    turn: {
      "other/.gitignore": "new\n",
      [`${ODD_FOLDER}/.gitignore`]: "cache/\n",
      "third/.gitignore": "unused\n",
    },
    kept: `${ODD_FOLDER}/cache/entry`,
    rules: {
      "other/.gitignore": "old\n",
      [`${ODD_FOLDER}/.gitignore`]: "cache/\n",
      "third/.gitignore": "gone",
    },
  },
  {
    label: "ignored itself since the checkpoint",
    before: { ".gitignore": "*.log\n" },
    turn: { ".gitignore": ".gitignore\n.env\n" },
    kept: ".env",
    rules: { ".gitignore": ".gitignore\n.env\n" },
  },
])(
  "files a rewind keeps stay ignored and survive the next one (.gitignore $label)",
  ({ before, turn, kept, rules }) =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("still-hidden");
      yield* Effect.forEach(Object.entries(before), ([file, text]) => folder.write(file, text));
      const ref = yield* folder.capture(2);
      yield* Effect.forEach(Object.entries(turn), ([file, text]) =>
        text === null
          ? folder.fs.remove(folder.path.join(folder.cwd, file))
          : folder.write(file, text),
      );
      yield* folder.write(kept, "only copy");
      yield* folder.write("made.txt", "made in the turn");

      for (const attempt of [3, 4]) {
        assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
        assert.strictEqual(yield* folder.read(kept), "only copy");
        assert.strictEqual(yield* folder.read("made.txt"), "gone");
        for (const [file, text] of Object.entries(rules))
          assert.strictEqual(yield* folder.read(file), text);
        assert.notInclude(yield* checkpointPaths(folder, yield* folder.capture(attempt)), kept);
        assert.strictEqual((yield* folder.restore(folder.broken))._tag, "Failure");
        assert.strictEqual(yield* folder.read(kept), "only copy");
      }
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each(["staged", "untracked"] as const)(
  "a nested rewind keeps files exposed by a changed parent .gitignore (%s)",
  (state) =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("parent-ignore");
      const cwd = folder.path.join(folder.cwd, "pkg");
      yield* folder.write(".gitignore", "*.local\n");
      yield* folder.write("pkg/file.txt", "before\n");
      yield* folder.git(["add", "."]);
      yield* folder.git(["commit", "-m", "ignore local settings"]);
      yield* folder.write("pkg/overrides.local", "only copy\n");
      const scope = { ...folder.scope, cwd };
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const snapshot = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 2,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.strictEqual(snapshot.status, "ready");

      if (state === "untracked")
        yield* folder.git(["update-index", "--assume-unchanged", ".gitignore"]);
      yield* folder.write(".gitignore", "dist/\n");
      yield* folder.write("pkg/file.txt", "turn edit\n");
      yield* folder.write("pkg/added.txt", "turn addition\n");
      if (state === "staged") yield* folder.git(["add", "pkg"]);
      yield* checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] });

      assert.strictEqual(yield* folder.read("pkg/overrides.local"), "only copy\n");
      assert.strictEqual(yield* folder.read("pkg/file.txt"), "before\n");
      assert.strictEqual(yield* folder.read("pkg/added.txt"), "gone");
      assert.strictEqual(yield* folder.read(".gitignore"), "dist/\n");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each(["uncommitted", "staged", "untracked"] as const)(
  "a nested rewind keeps files exposed when an %s parent .gitignore rule is removed",
  (origin) =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture(`parent-ignore-${origin}`);
      const cwd = folder.path.join(folder.cwd, "pkg");
      if (origin !== "untracked") yield* folder.write(".gitignore", "*.log\n");
      yield* folder.write("pkg/file.txt", "before\n");
      yield* folder.git(["add", "."]);
      yield* folder.git(["commit", "-m", "initial nested setup"]);

      yield* folder.write(".gitignore", origin === "untracked" ? "*.local\n" : "*.log\n*.local\n");
      if (origin === "staged") yield* folder.git(["add", ".gitignore"]);
      yield* folder.write("pkg/overrides.local", "only copy\n");

      const scope = { ...folder.scope, cwd };
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const snapshot = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 2,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.strictEqual(snapshot.status, "ready");

      if (origin === "untracked") {
        yield* folder.fs.remove(folder.path.join(folder.cwd, ".gitignore"));
      } else {
        yield* folder.write(".gitignore", "*.log\n");
      }
      yield* folder.write("pkg/file.txt", "turn edit\n");
      yield* folder.write("pkg/added.txt", "turn addition\n");
      const after = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 3,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.strictEqual(after.status, "ready");
      const diff = yield* driver.checkpoints.diffCheckpoints({
        cwd,
        fromCheckpointRef: snapshot.ref,
        toCheckpointRef: after.ref,
        fallbackFromToHead: false,
        ignoreWhitespace: false,
      });
      assert.notInclude(diff, ".gitignore");

      yield* checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] });

      assert.strictEqual(yield* folder.read("pkg/overrides.local"), "only copy\n");
      assert.strictEqual(yield* folder.read("pkg/file.txt"), "before\n");
      assert.strictEqual(yield* folder.read("pkg/added.txt"), "gone");
      assert.strictEqual(
        yield* folder.read(".gitignore"),
        origin === "untracked" ? "gone" : "*.log\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a nested rewind handles legacy checkpoints without parent ignore metadata", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("parent-ignore-legacy");
    const cwd = folder.path.join(folder.cwd, "pkg");
    yield* folder.write(".gitignore", "*.local\n");
    yield* folder.write("pkg/file.txt", "before\n");
    yield* folder.git(["add", "."]);
    yield* folder.git(["commit", "-m", "ignore local settings"]);
    yield* folder.write("pkg/overrides.local", "only copy\n");
    const scope = { ...folder.scope, cwd };
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const snapshot = yield* checkpoints.capture({
      scope,
      runId: scope.runId,
      nodeId: scope.nodeId!,
      ordinalWithinScope: 2,
      appRunOrdinal: null,
      capturedAt: scope.createdAt,
    });
    assert.strictEqual(snapshot.status, "ready");
    // Rewrite the checkpoint commit without any T3-Parent-Ignore trailer, like an older app.
    const legacyCommit = (yield* folder.git([
      "commit-tree",
      `${snapshot.ref}^{tree}`,
      "-p",
      "HEAD",
      "-m",
      `t3 checkpoint ref=${snapshot.ref}\n\nT3-Captured-At: 1700000000000`,
    ])).trim();
    yield* folder.git(["update-ref", snapshot.ref, legacyCommit]);

    yield* folder.git(["update-index", "--assume-unchanged", ".gitignore"]);
    yield* folder.write(".gitignore", "dist/\n");
    yield* folder.write("pkg/file.txt", "turn edit\n");
    yield* folder.write("pkg/added.txt", "turn addition\n");
    yield* checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] });

    assert.strictEqual(yield* folder.read("pkg/overrides.local"), "only copy\n");
    assert.strictEqual(yield* folder.read("pkg/file.txt"), "before\n");
    assert.strictEqual(yield* folder.read("pkg/added.txt"), "gone");

    // When parent ignore metadata is marked overflow/unreadable, err on keeping untracked files.
    const overflowCommit = (yield* folder.git([
      "commit-tree",
      `${snapshot.ref}^{tree}`,
      "-p",
      "HEAD",
      "-m",
      `t3 checkpoint ref=${snapshot.ref}\n\nT3-Captured-At: 1700000000000\nT3-Parent-Ignore: v1:overflow`,
    ])).trim();
    yield* folder.git(["update-ref", snapshot.ref, overflowCommit]);
    yield* folder.write("pkg/file.txt", "turn edit 2\n");
    yield* folder.write("pkg/maybe-ignored.txt", "keep safely\n");
    yield* checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] });

    assert.strictEqual(yield* folder.read("pkg/file.txt"), "before\n");
    assert.strictEqual(yield* folder.read("pkg/maybe-ignored.txt"), "keep safely\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect(
  "a nested rewind skips parent rule checkout when unchanged and refuses cleanly before mutating on failure",
  () =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("parent-ignore-fail");
      const cwd = folder.path.join(folder.cwd, "pkg");
      yield* folder.write(".gitignore", "*.local\n");
      yield* folder.write("pkg/.gitignore", "*.tmp\n");
      yield* folder.write(".gitattributes", "pkg/.gitignore filter=broken\n");
      yield* folder.write("pkg/file.txt", "before\n");
      yield* folder.git(["add", "."]);
      yield* folder.git(["commit", "-m", "setup nested filter"]);
      yield* folder.write("pkg/overrides.local", "only copy\n");
      const scope = { ...folder.scope, cwd };
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const snapshot = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 2,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.strictEqual(snapshot.status, "ready");

      // A failing checkout filter on pkg/.gitignore is skipped while parent .gitignore is unchanged.
      yield* folder.git(["config", "filter.broken.clean", "cat"]);
      yield* folder.git(["config", "filter.broken.smudge", "false"]);
      yield* folder.git(["config", "filter.broken.required", "true"]);
      yield* folder.write("pkg/file.txt", "turn edit\n");
      yield* folder.write("pkg/added.txt", "turn addition\n");
      yield* checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] });
      assert.strictEqual(yield* folder.read("pkg/file.txt"), "before\n");
      assert.strictEqual(yield* folder.read("pkg/added.txt"), "gone");
      assert.strictEqual(yield* folder.read("pkg/overrides.local"), "only copy\n");

      // Once parent .gitignore changes, failing to read parent rules stops before mutating files or index.
      yield* folder.write(".gitignore", "dist/\n");
      yield* folder.write("pkg/file.txt", "keep-turn-edit\n");
      yield* folder.write("pkg/added.txt", "keep-turn-addition\n");
      yield* folder.git(["add", "pkg/file.txt"]);
      const direct = yield* Effect.result(
        driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef: snapshot.ref,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(direct._tag, "Failure");
      assert.strictEqual(yield* folder.read("pkg/file.txt"), "keep-turn-edit\n");
      assert.strictEqual(yield* folder.read("pkg/added.txt"), "keep-turn-addition\n");
      assert.strictEqual(yield* folder.read("pkg/overrides.local"), "only copy\n");
      assert.strictEqual(
        (yield* folder.git(["diff", "--cached", "--name-only"])).trim(),
        "pkg/file.txt",
      );
      const gitEntries = yield* folder.fs.readDirectory(folder.path.join(folder.cwd, ".git"));
      assert.isFalse(gitEntries.some((name) => name.startsWith("t3-checkpoint-ignore-")));

      const serviceResult = yield* Effect.result(
        checkpoints.restore({ targets: [{ scope, checkpoint: snapshot }], scopes: [scope] }),
      );
      assert(serviceResult._tag === "Failure");
      const message = CheckpointRollbackService.rollbackFailureClientMessage(
        new CheckpointRollbackService.CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: ThreadId.make("thread:parent-ignore-fail"),
          providerThreadId: ProviderThreadId.make("provider-thread:parent-ignore-fail"),
          checkpointId: CheckpointId.make("checkpoint:parent-ignore-fail"),
          cause: serviceResult.failure,
        }),
      );
      assert.include(message, "parent folder's ignore rules");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("checkRestorable waits for in-flight workspace work before checking the index lock", () =>
  Effect.gen(function* () {
    const cwd = "/tmp/workspace-lock-check";
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:lock-wait"),
      threadId: ThreadId.make("thread:lock-wait"),
      runId: RunId.make("run:lock-wait:1"),
      nodeId: NodeId.make("node:lock-wait:1"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:lock-wait"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd,
      createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    };
    const ref = CheckpointRef.make("refs/t3/test/lock-wait/1");
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let locked = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerNoTrackedFolders,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(true),
            captureCheckpoint: () =>
              Effect.gen(function* () {
                locked = true;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                locked = false;
                return null;
              }),
            checkRestoreIndex: (targetCwd) =>
              locked
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: "test.checkRestoreIndex",
                      command: "git restore",
                      cwd: targetCwd,
                      exitCode: 128,
                      detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
                    }),
                  )
                : Effect.void,
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(new Set()),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const capturing = yield* checkpoints
        .capture({
          scope,
          runId: scope.runId,
          nodeId: scope.nodeId!,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          capturedAt: scope.createdAt,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const checking = yield* checkpoints
        .checkRestorable([
          {
            scope,
            checkpoint: { ordinalWithinScope: 1, ref, status: "ready" },
          },
        ])
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(capturing);
      yield* Fiber.join(checking);
    }).pipe(Effect.provide(layerTest));
  }),
);
it.effect("a rewind restores .gitignore when it hides nothing the rewind keeps", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("plain-rules");
    yield* folder.write(".gitignore", "dist/\n");
    yield* folder.write("dist/old.js", "ignored since before the checkpoint");
    const ref = yield* folder.capture(2);
    // Shown in the turn, so the snapshot has it; the checkpoint's rules still spare it.
    yield* folder.write(".gitignore", "other/\n");
    yield* folder.write("made.txt", "made in the turn");
    assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
    assert.strictEqual(yield* folder.read(".gitignore"), "dist/\n");
    assert.strictEqual(yield* folder.read("dist/old.js"), "ignored since before the checkpoint");
    assert.strictEqual(yield* folder.read("made.txt"), "gone");

    // The same while the changed .gitignore stays for another file.
    yield* folder.write(".gitignore", ".env\n");
    yield* folder.write(".env", "only copy");
    assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
    assert.strictEqual(yield* folder.read(".gitignore"), ".env\n");
    assert.strictEqual(yield* folder.read(".env"), "only copy");
    assert.strictEqual(yield* folder.read("dist/old.js"), "ignored since before the checkpoint");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("files hidden by the user's own excludes stay through a rewind", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("own-excludes");
    yield* folder.write(".git/info/exclude", "*.local\n.gitignore\n");
    yield* folder.write("a.local", "only copy");
    yield* folder.write(".gitignore", "*.env\n");
    yield* folder.write("b.env", "only copy");
    assert.strictEqual((yield* folder.restore(folder.baseline))._tag, "Success");
    assert.strictEqual(yield* folder.read("a.local"), "only copy");
    assert.strictEqual(yield* folder.read("b.env"), "only copy");
    assert.strictEqual(yield* folder.read(".gitignore"), "*.env\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each<{
  readonly label: string;
  readonly before: string;
  readonly ignore: string;
  readonly now: string;
}>([
  { label: "an edited file", before: ".env", ignore: ".env", now: ".env" },
  { label: "a folder in place of a file", before: "build", ignore: "build/", now: "build/a/b" },
  { label: "a file in place of a folder", before: "build/a/b", ignore: "build", now: "build" },
])(
  "a failed rewind puts back $label that was ignored after the checkpoint",
  ({ before, ignore, now }) =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("ignored-later");
      const other = yield* makeRewindFixture("ignored-later-other");
      yield* folder.write(before, "old\n");
      const ref = yield* folder.capture(2);
      yield* folder.fs.remove(folder.path.join(folder.cwd, before.split("/")[0]!), {
        recursive: true,
      });
      yield* folder.write(".gitignore", `${ignore}\n`);
      yield* folder.write(now, "my edit\n");

      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const result = yield* Effect.result(
        checkpoints.restore({
          targets: [folder.target(ref), other.target(other.broken)],
          scopes: [folder.scope, other.scope],
        }),
      );

      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(yield* folder.read(now), "my edit\n");
      assert.strictEqual(yield* folder.read(".gitignore"), `${ignore}\n`);
      assert.strictEqual(yield* folder.git(["diff", "--cached", "--name-only"]), "");
      assert.notInclude(yield* checkpointPaths(folder, yield* folder.capture(3)), now);

      assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
      assert.strictEqual(yield* folder.read(before), "old\n");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each([
  { label: "too many files", files: 2_001, first: "0" },
  { label: "a Git repository", files: 1, first: ".git/HEAD" },
])("a rewind changes nothing when an ignored folder in its way holds $label", ({ files, first }) =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("large-folder");
    yield* folder.write("build", "old\n");
    const ref = yield* folder.capture(2);
    yield* folder.fs.remove(folder.path.join(folder.cwd, "build"));
    yield* folder.write(".gitignore", "build/\n");
    yield* folder.write("file.txt", "my edit\n");
    yield* Effect.forEach(
      Array.from({ length: files }, (_, index) => (index === 0 ? first : String(index))),
      (file) => folder.write(`build/${file}`, "only copy"),
      { concurrency: 16, discard: true },
    );
    assert.strictEqual((yield* folder.restore(ref))._tag, "Failure");
    assert.strictEqual(yield* folder.read(`build/${first}`), "only copy");
    assert.strictEqual(yield* folder.read("file.txt"), "my edit\n");
    assert.deepEqual(yield* folder.preRewindRefs, []);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind leaves a submodule alone when its snapshot failed", () =>
  Effect.gen(function* () {
    const source = yield* makeRewindFixture("submodule-source");
    const folder = yield* makeRewindFixture("submodule");
    yield* folder.git(["-c", "protocol.file.allow=always", "submodule", "add", source.cwd, "sub"]);
    yield* folder.git(["commit", "-m", "submodule"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { cwd } = folder;
    const target = CheckpointRef.make("refs/t3/checkpoints/submodule/1");
    const before = CheckpointRef.make("refs/t3/checkpoints/submodule/pre-rewind");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: target });
    yield* folder.write("file.txt", "agent\n");
    yield* folder.write("sub/file.txt", "my edit\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: before });
    yield* folder.git(["-C", "sub", "update-ref", "-d", before]);
    const restore = driver.checkpoints.restoreCheckpoint({
      cwd,
      checkpointRef: target,
      recoverableFrom: [before],
    });
    assert.isTrue(yield* restore);
    assert.strictEqual(yield* folder.read("file.txt"), "committed\n");
    assert.strictEqual(yield* folder.read("sub/file.txt"), "my edit\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: before });
    assert.isTrue(yield* restore);
    assert.strictEqual(yield* folder.read("sub/file.txt"), "committed\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind reports a submodule it could not restore, and puts it back whole", () =>
  Effect.gen(function* () {
    const source = yield* makeRewindFixture("submodule-source");
    const folder = yield* makeRewindFixture("submodule-left");
    for (const name of ["large", "broken", "fine", "uncaptured"])
      yield* folder.git(["-c", "protocol.file.allow=always", "submodule", "add", source.cwd, name]);
    yield* folder.git(["commit", "-m", "submodules"]);
    yield* folder.write("large/build", "old\n");
    const ref = yield* folder.capture(2);
    yield* folder.git(["-C", "broken", "config", "user.email", "test@test.com"]);
    yield* folder.git(["-C", "broken", "config", "user.name", "Test"]);
    // Its restore starts, and then fails on a file whose contents are missing.
    const tree = yield* folder.git(["-C", "broken", "mktree", "--missing"], {
      stdin: `100644 blob ${"1".repeat(40)}	file.txt
`,
    });
    const broken = yield* folder.git([
      "-C",
      "broken",
      "commit-tree",
      tree,
      "-p",
      "HEAD",
      "-m",
      "x",
    ]);
    yield* folder.git(["-C", "broken", "update-ref", ref, broken]);
    yield* folder.git(["-C", "uncaptured", "update-ref", "-d", ref]);

    const rewind = Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const left: Array<string> = [];
      yield* checkpoints.restore({
        targets: [folder.target(ref)],
        scopes: [folder.scope],
        onSubmoduleLeft: (cwd) => void left.push(folder.path.relative(folder.cwd, cwd)),
      });
      return left.toSorted();
    });
    const before = yield* rewind;
    // Unchanged, so there was nothing to undo.
    assert.notInclude(before, "uncaptured");

    yield* folder.fs.remove(folder.path.join(folder.cwd, "large/build"));
    yield* folder.write("large/.gitignore", "build/\n");
    yield* folder.write("large/build/.git/HEAD", "only copy");
    for (const name of ["large", "broken", "fine", "uncaptured"])
      yield* folder.write(`${name}/file.txt`, "my edit\n");
    yield* folder.write("broken/new.txt", "my file\n");

    assert.deepEqual(yield* rewind, ["broken", "large", "uncaptured"]);
    for (const name of ["large", "broken", "uncaptured"])
      assert.strictEqual(yield* folder.read(`${name}/file.txt`), "my edit\n");
    assert.strictEqual(yield* folder.read("broken/new.txt"), "my file\n");
    assert.strictEqual(yield* folder.read("large/build/.git/HEAD"), "only copy");
    assert.strictEqual(yield* folder.read("fine/file.txt"), "committed\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind to before a submodule was added leaves no snapshot in it", () =>
  Effect.gen(function* () {
    const source = yield* makeRewindFixture("submodule-source");
    const folder = yield* makeRewindFixture("submodule-added");
    yield* folder.git(["-c", "protocol.file.allow=always", "submodule", "add", source.cwd, "sub"]);
    yield* folder.write("sub/file.txt", "my edit\n");
    assert.strictEqual((yield* folder.restore(folder.baseline))._tag, "Success");
    assert.strictEqual(yield* folder.read("sub/file.txt"), "my edit\n");
    assert.strictEqual(
      yield* folder.git(["-C", "sub", "for-each-ref", "--format=%(refname)", "refs/t3"]),
      "",
    );
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

/** What the client shows for a rewind that failed with `error`. */
const rewindFailureMessage = (cause: unknown) =>
  CheckpointRollbackService.rollbackFailureClientMessage(
    new CheckpointRollbackService.CheckpointRollbackExecutionError({
      reason: "unexpected-failure",
      threadId: ThreadId.make("thread:message"),
      providerThreadId: ProviderThreadId.make("provider-thread:message"),
      checkpointId: CheckpointId.make("checkpoint:message"),
      cause,
    }),
  );

it.effect("a rewind says which file to rename when Git cannot protect its name", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("unprotectable");
    yield* folder.write("deep/.gitignore", "*~1\n");
    yield* folder.write("deep/git~1", "only copy");
    yield* folder.write("made.txt", "made in the turn");
    const result = yield* folder.restore(folder.baseline);
    assert(result._tag === "Failure");
    const message = rewindFailureMessage(result.failure);
    assert.include(message, folder.path.join(folder.cwd, "deep/git~1"));
    assert.include(message, "Rename or move it");
    assert.strictEqual(yield* folder.read("deep/git~1"), "only copy");
    assert.strictEqual(yield* folder.read("made.txt"), "made in the turn");
    assert.strictEqual(yield* folder.read("deep/.gitignore"), "*~1\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a folder the snapshot already has does not count as too many files", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("visible-folder");
    yield* folder.write("lib", "old\n");
    const ref = yield* folder.capture(2);
    yield* folder.fs.remove(folder.path.join(folder.cwd, "lib"));
    yield* folder.write(".gitignore", "*.env\n");
    yield* folder.write("lib/.env", "ignored");
    yield* Effect.forEach(
      Array.from({ length: 2_001 }, (_, index) => `lib/${index}`),
      (file) => folder.write(file, "made in the turn"),
      { concurrency: 16, discard: true },
    );
    assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
    assert.strictEqual(yield* folder.read("lib"), "old\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind changes nothing when it would write into an ignored repository", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("nested-repository");
    yield* folder.write("vendor/deep/x", "old\n");
    const ref = yield* folder.capture(2);
    yield* folder.write(".gitignore", "vendor/\n");
    yield* folder.git(["init", "vendor"]);
    yield* folder.write("vendor/deep/x", "my edit\n");
    yield* folder.write("file.txt", "my edit\n");
    const result = yield* folder.restore(ref);
    assert(result._tag === "Failure");
    assert.include(
      rewindFailureMessage(result.failure),
      `${folder.path.join(folder.cwd, "vendor")} is in the way`,
    );
    assert.strictEqual(yield* folder.read("vendor/deep/x"), "my edit\n");
    assert.strictEqual(yield* folder.read("file.txt"), "my edit\n");
    // With nothing of the repository's to replace, the checkpoint's file comes back.
    yield* folder.fs.remove(folder.path.join(folder.cwd, "vendor/deep/x"));
    assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
    assert.strictEqual(yield* folder.read("vendor/deep/x"), "old\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

// Other systems refuse or change such names.
const itOnLinux = it.effect.runIf(HostProcess.Platform.defaultValue() === "linux");

itOnLinux("a failed rewind puts back ignored files whose names are not UTF-8", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("bytes");
    const other = yield* makeRewindFixture("bytes-other");
    const bytes = (name: string) => Buffer.from(`${folder.cwd}/${name}`, "latin1");
    const files = ["\u00ff.txt", "\u00fe.txt", "\u00fd/x"];
    const contents = () => files.map((file) => NodeFS.readFileSync(bytes(file), "utf8"));
    NodeFS.mkdirSync(bytes("\u00fd"));
    for (const file of files) NodeFS.writeFileSync(bytes(file), "old");
    NodeFS.writeFileSync(bytes("\u00fc"), "old");
    const ref = yield* folder.capture(2);
    yield* folder.write(".gitignore", "*\n!.gitignore\n");
    for (const file of files) NodeFS.writeFileSync(bytes(file), "my edit");
    // A folder in place of a file, with one of its own below.
    NodeFS.rmSync(bytes("\u00fc"));
    NodeFS.mkdirSync(bytes("\u00fc/\u00fb"), { recursive: true });
    NodeFS.writeFileSync(bytes("\u00fc/\u00fb/y"), "my file");

    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const failed = yield* Effect.result(
      checkpoints.restore({
        targets: [folder.target(ref), other.target(other.broken)],
        scopes: [folder.scope, other.scope],
      }),
    );
    assert.strictEqual(failed._tag, "Failure");
    assert.deepEqual(contents(), ["my edit", "my edit", "my edit"]);
    assert.strictEqual(NodeFS.readFileSync(bytes("\u00fc/\u00fb/y"), "utf8"), "my file");
    assert.strictEqual((yield* folder.restore(ref))._tag, "Success");
    assert.deepEqual(contents(), ["old", "old", "old"]);
    assert.strictEqual(NodeFS.readFileSync(bytes("\u00fc"), "utf8"), "old");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

itOnLinux("a rewind brings back deleted files beside others whose names decode the same", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("same-text");
    const bytes = (name: string) => Buffer.from(`${folder.cwd}/${name}`, "latin1");
    const files = ["\u00ff", "\u00fe", "\u00fd/x", "\u00fd/y"];
    NodeFS.mkdirSync(bytes("\u00fd"));
    for (const file of files) NodeFS.writeFileSync(bytes(file), "old");
    const ref = yield* folder.capture(2);
    NodeFS.rmSync(bytes("\u00ff"));
    NodeFS.rmSync(bytes("\u00fd/x"));
    const restored = yield* folder.restore(ref);
    assert.strictEqual(restored._tag, "Success");
    assert.deepEqual(
      files.map((file) => NodeFS.readFileSync(bytes(file), "utf8")),
      ["old", "old", "old", "old"],
    );
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a failed rewind keeps the snapshot of a submodule it cannot put back, and says so", () =>
  Effect.gen(function* () {
    const source = yield* makeRewindFixture("submodule-source");
    const folder = yield* makeRewindFixture("submodule-stuck");
    const other = yield* makeRewindFixture("submodule-stuck-other");
    yield* folder.git(["-c", "protocol.file.allow=always", "submodule", "add", source.cwd, "sub"]);
    yield* folder.git(["commit", "-m", "submodule"]);
    const ref = yield* folder.capture(2);
    yield* folder.write("sub/file.txt", "my edit\n");
    // Git can store the edit, but writing it out again fails.
    yield* folder.git(["-C", "sub", "config", "filter.stuck.clean", "cat"]);
    yield* folder.git([
      "-C",
      "sub",
      "config",
      "filter.stuck.smudge",
      "sh -c 'if grep -q edit; then exit 1; else echo committed; fi'",
    ]);
    yield* folder.git(["-C", "sub", "config", "filter.stuck.required", "true"]);
    const attributes = yield* folder.git([
      "-C",
      "sub",
      "rev-parse",
      "--git-path",
      "info/attributes",
    ]);
    const attributesPath = folder.path.resolve(folder.cwd, "sub", attributes);
    yield* folder.fs.makeDirectory(folder.path.dirname(attributesPath), { recursive: true });
    yield* folder.fs.writeFileString(attributesPath, "file.txt filter=stuck\n");

    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const result = yield* Effect.result(
      checkpoints.restore({
        targets: [folder.target(ref), other.target(other.broken)],
        scopes: [folder.scope, other.scope],
      }),
    );
    assert(result._tag === "Failure");
    const sub = folder.path.join(folder.cwd, "sub");
    assert.include(
      rewindFailureMessage(result.failure),
      `The submodule ${sub} could not be put back`,
    );
    assert.include(rewindFailureMessage(result.failure), folder.preRewindRef);
    assert.strictEqual(
      yield* folder.git(["-C", "sub", "show", `${folder.preRewindRef}:file.txt`]),
      "my edit",
    );
    assert.deepEqual(yield* other.preRewindRefs, []);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a rewind reports a changed repository inside that .gitmodules does not name", () =>
  Effect.gen(function* () {
    const folder = yield* makeRewindFixture("unnamed-gitlink");
    yield* folder.git(["init", "inner"]);
    yield* folder.write("inner/file.txt", "committed\n");
    yield* folder.git(["-C", "inner", "add", "."]);
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
    yield* folder.git(["-C", "inner", ...identity, "commit", "-m", "inner"]);
    yield* folder.git(["add", "inner"]);
    yield* folder.git(["commit", "-m", "gitlink"]);
    const ref = yield* folder.capture(2);
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const left: Array<string> = [];
    const rewind = checkpoints.restore({
      targets: [folder.target(ref)],
      scopes: [folder.scope],
      onSubmoduleLeft: (cwd) => void left.push(folder.path.basename(cwd)),
    });
    yield* rewind;
    assert.deepEqual(left, []);
    yield* folder.write("inner/file.txt", "my edit\n");
    yield* rewind;
    assert.deepEqual(left, ["inner"]);
    assert.strictEqual(yield* folder.read("inner/file.txt"), "my edit\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("deleting refs in a folder that is no longer a repository is not retried", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" });
    const spawned = yield* VcsProcess.VcsProcess;
    let tries = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          ...spawned,
          run: (input) => {
            if (input.args.includes("update-ref")) tries++;
            return spawned.run(input);
          },
        }),
      ),
    );
    // The clock never moves, so waiting for a retry would hang here.
    yield* Effect.exit(
      driver.checkpoints.deleteCheckpointRefs({
        cwd,
        checkpointRefs: [CheckpointRef.make("refs/t3/checkpoints/gone/1")],
      }),
    );
    assert.strictEqual(tries, 1);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each([{ fails: false }, { fails: true }])(
  "a rewind keeps files that only a newer .gitignore hid (fails in another folder: $fails)",
  ({ fails }) =>
    Effect.gen(function* () {
      const folder = yield* makeRewindFixture("hidden");
      const other = yield* makeRewindFixture("hidden-other");
      const hidden = [".env", "config/[a] #1 !.env", "config/\u65e5\u672c.env"];
      yield* folder.write(".gitignore", "*.env\n");
      yield* folder.write("made/.gitignore", "cache/\n");
      yield* folder.write("made/cache/entry", "KEY=made/cache/entry");
      for (const file of hidden) yield* folder.write(file, `KEY=${file}`);
      yield* folder.write("config/agent.txt", "made in the turn\n");

      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const result = yield* Effect.result(
        checkpoints.restore({
          targets: [
            folder.target(folder.baseline),
            other.target(fails ? other.broken : other.baseline),
          ],
          scopes: [folder.scope, other.scope],
        }),
      );

      assert.strictEqual(result._tag, fails ? "Failure" : "Success");
      for (const file of [...hidden, "made/cache/entry"])
        assert.strictEqual(yield* folder.read(file), `KEY=${file}`);
      // Without it, what it hid would show as new files.
      assert.strictEqual(yield* folder.read(".gitignore"), "*.env\n");
      assert.strictEqual(
        yield* folder.read("config/agent.txt"),
        fails ? "made in the turn\n" : "gone",
      );
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("puts back what was staged when a file rewind fails partway", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }));
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (args: ReadonlyArray<string>, stdin?: string) =>
      driver
        .execute({ operation: "test", cwd, args, ...(stdin === undefined ? {} : { stdin }) })
        .pipe(Effect.map((result) => result.stdout));
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "core.autocrlf", "false"]);
    const file = path.join(cwd, "file.txt");
    yield* fs.writeFileString(file, "committed\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    // A checkpoint whose file lost its contents, so the restore starts and then fails.
    const tree = (yield* git(
      ["mktree", "--missing"],
      `100644 blob ${"1".repeat(40)}\tfile.txt\n`,
    )).trim();
    const ref = CheckpointRef.make("refs/t3/checkpoints/broken/1");
    yield* git([
      "update-ref",
      ref,
      (yield* git(["commit-tree", tree, "-p", "HEAD", "-m", "broken"])).trim(),
    ]);
    yield* fs.writeFileString(file, "staged\n");
    yield* fs.writeFileString(path.join(cwd, "added.txt"), "added\n");
    yield* git(["add", "."]);
    yield* fs.writeFileString(file, "edited after staging\n");
    const before = yield* git(["status", "--porcelain"]);

    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = { id: CheckpointScopeId.make("checkpoint-scope:rewind:staged"), cwd };
    const result = yield* Effect.result(
      checkpoints.restore({
        targets: [{ scope, checkpoint: { ordinalWithinScope: 1, ref, status: "ready" } }],
        scopes: [scope],
      }),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(yield* fs.readFileString(file), "edited after staging\n");
    assert.strictEqual(yield* git(["show", ":file.txt"]), "staged\n");
    assert.strictEqual(yield* git(["status", "--porcelain"]), before);
    const leftovers = yield* fs.readDirectory(path.join(cwd, ".git"));
    assert.isFalse(leftovers.some((entry) => entry.startsWith("t3code-rewind-index-")));
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("puts a folder back that the failed restore removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const repository = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }),
    );
    const cwd = path.join(repository, "app");
    yield* fs.makeDirectory(cwd);
    let removeOnRestore = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
          layerEmptyWorkspaceFolders,
          CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer)),
        ),
      ),
      Layer.provide(
        Layer.succeed(VcsProcess.VcsProcess, {
          run: (input) =>
            removeOnRestore && input.args.includes("restore")
              ? Effect.gen(function* () {
                  removeOnRestore = false;
                  yield* fs.remove(cwd, { recursive: true }).pipe(Effect.orDie);
                  return yield* new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: "git",
                    cwd: input.cwd,
                    timeoutMs: 1,
                  });
                })
              : process.run(input),
        }),
      ),
    );
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "test", cwd: repository, args })
        .pipe(Effect.map((result) => result.stdout));
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "core.autocrlf", "false"]);
    const file = path.join(cwd, "file.txt");
    yield* fs.writeFileString(file, "committed\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    const ref = CheckpointRef.make("refs/t3/checkpoints/removed/1");
    yield* git(["update-ref", ref, "HEAD"]);
    yield* fs.writeFileString(file, "staged\n");
    yield* git(["add", "."]);
    yield* fs.writeFileString(file, "edited after staging\n");
    const scope = { id: CheckpointScopeId.make("checkpoint-scope:rewind:removed"), cwd };
    const result = yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      removeOnRestore = true;
      return yield* Effect.result(
        checkpoints.restore({
          targets: [{ scope, checkpoint: { ordinalWithinScope: 1, ref, status: "ready" } }],
          scopes: [scope],
        }),
      );
    }).pipe(Effect.provide(layerTest, { local: true }));
    assert.strictEqual(result._tag, "Failure");
    assert.isFalse(removeOnRestore);
    assert.strictEqual(yield* fs.readFileString(file), "edited after staging\n");
    assert.strictEqual(yield* git(["show", ":app/file.txt"]), "staged\n");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("leaves no pre-rewind snapshot behind when Git cannot read the index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }));
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args }).pipe(Effect.map((result) => result.stdout));
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["commit", "--allow-empty", "-m", "initial"]);
    const ref = CheckpointRef.make("refs/t3/checkpoints/unreadable/1");
    yield* git(["update-ref", ref, "HEAD"]);
    yield* fs.writeFileString(path.join(cwd, ".git", "index"), "not an index");

    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = { id: CheckpointScopeId.make("checkpoint-scope:rewind:unreadable"), cwd };
    const result = yield* Effect.result(
      checkpoints.restore({
        targets: [{ scope, checkpoint: { ordinalWithinScope: 1, ref, status: "ready" } }],
        scopes: [scope],
      }),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(
      (yield* git(["for-each-ref", "--format=%(refname)", "refs/t3"])).trim(),
      ref,
    );
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect(
  "stays silent when a tracked repository declines a baseline, but warns on real failures",
  () =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:unsupported-repository-baseline"),
        threadId: ThreadId.make("thread:unsupported-repository-baseline"),
        runId: RunId.make("run:unsupported-repository-baseline:1"),
        nodeId: NodeId.make("node:unsupported-repository-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:unsupported-repository-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/root",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
      };
      const thread = {
        projectId: ProjectId.make("project:unsupported-repository-baseline"),
        worktreePath: null,
      };
      for (const { captureError, expectedWarnings } of [
        {
          captureError: new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.resolve",
            kind: "unknown" as const,
            detail: "No supported VCS repository was detected at /repo/tracked.",
          }),
          expectedWarnings: 0,
        },
        {
          captureError: new VcsProcessTimeoutError({
            operation: "test.capture",
            command: "git",
            cwd: "/repo/tracked",
            timeoutMs: 30000,
          }),
          expectedWarnings: 1,
        },
      ]) {
        const warnings: Array<ReadonlyArray<unknown>> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(Array.isArray(message) ? message : [message]);
          }
        });
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              CheckpointRefsTestkit.layerCheckpointRefsWithoutRows,
              Layer.merge(
                NodeServices.layer,
                Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                  forThread: () =>
                    Effect.succeed({
                      folders: [
                        {
                          path: "/repo/tracked",
                          name: "tracked",
                          isGitRepository: true,
                          repositoryPath: "/repo/tracked",
                        },
                      ],
                      extraRoots: [],
                    }),
                  submodules: () => Effect.succeed([]),
                }),
              ),
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: (cwd) => Effect.succeed(cwd === "/repo/tracked"),
                resolveCleanHead: () => Effect.succeed(null),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
          assert.strictEqual(warnings.length, expectedWarnings);
        }).pipe(Effect.provide(layerTest));
      }
    }),
);
