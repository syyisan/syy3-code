import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2Checkpoint,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import { layerCheckpointRefs } from "../orchestration-v2/testkit/CheckpointRefsTestkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointRefs from "./CheckpointRefs.ts";
import * as CheckpointStore from "./CheckpointStore.ts";

const threadId = ThreadId.make("import:codex:shared-session");
const projectId = ProjectId.make("project:two-homes");
const nodeId = NodeId.make("node:two-homes");
// Git dates a snapshot by the real clock, which the test clock does not move.
const createdAt = DateTime.nowUnsafe();
const earlier = (parts: Parameters<typeof DateTime.subtract>[1]) =>
  DateTime.subtract(createdAt, parts);
const layerPlatform = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const identity = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

/** A repository with a submodule, which a capture of the repository also writes to. */
const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-two-homes-" }));
  const root = path.join(base, "project");
  const nested = path.join(root, "nested");
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    process
      .run({ operation: "test.git", command: "git", cwd, args })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  const source = path.join(base, "source");
  for (const cwd of [source, root]) {
    yield* fs.makeDirectory(cwd);
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* git(cwd, ["config", "core.autocrlf", "false"]);
    yield* fs.writeFileString(path.join(cwd, "file.txt"), "committed\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial"]);
  }
  yield* git(root, ["-c", "protocol.file.allow=always", "submodule", "add", source, "nested"]);
  yield* git(root, ["commit", "-m", "submodule"]);
  const files = [root, nested].map((cwd) => path.join(cwd, "file.txt"));
  return {
    root,
    nested,
    git,
    write: (text: string) =>
      Effect.forEach(files, (file) => fs.writeFileString(file, text), { discard: true }),
    read: Effect.forEach(files, (file) => fs.readFileString(file)),
    /** Makes a snapshot, in the submodule too, one that was taken at `date`. */
    date: Effect.fn(function* (ref: string, date: DateTime.DateTime) {
      for (const cwd of [root, nested]) {
        const { stdout } = yield* process.run({
          operation: "test.git",
          command: "git",
          cwd,
          args: ["commit-tree", `${ref}^{tree}`, "-p", `${ref}^1`, "-m", "snapshot"],
          env: { GIT_COMMITTER_DATE: DateTime.formatIso(date), ...identity },
        });
        yield* git(cwd, ["update-ref", ref, stdout.trim()]);
      }
    }),
    refs: (cwd: string) =>
      git(cwd, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/t3/"]).pipe(
        Effect.map((stdout) => stdout.split("\n").filter(Boolean)),
      ),
  };
});

/** One data home: its environment id and its own database, on a repository others share. */
const openHome = Effect.fn(function* (name: string, root: string) {
  const context = yield* Layer.build(
    CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer)),
          Layer.mock(WorkspaceFolders.WorkspaceFolders)({
            forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
            submodules: () => Effect.succeed([]),
          }),
        ),
      ),
      Layer.provideMerge(layerCheckpointRefs(name)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    ),
  );
  const checkpoints = Context.get(context, CheckpointService.CheckpointServiceV2);
  const refs = Context.get(context, CheckpointRefs.CheckpointRefs);
  const sql = Context.get(context, SqlClient.SqlClient);
  const scope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:two-homes"),
    rootNodeId: nodeId,
    providerThreadId: ProviderThreadId.make("provider-thread:two-homes"),
    cwd: root,
    createdAt,
  });
  /** A baseline's row has no run. */
  const record = (
    checkpoint: Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "ref" | "status">,
    { capturedAt = createdAt, baseline = false } = {},
  ) =>
    sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
      checkpoint_id: `checkpoint:${checkpoint.ordinalWithinScope}`,
      thread_id: threadId,
      scope_id: scope.id,
      run_id: baseline ? null : `run:${checkpoint.ordinalWithinScope}`,
      node_id: nodeId,
      ordinal_within_scope: checkpoint.ordinalWithinScope,
      status: checkpoint.status,
      captured_at: DateTime.formatIso(capturedAt),
      payload_json: JSON.stringify({ ref: checkpoint.ref }),
    })}`;
  return {
    checkpoints,
    refs,
    scope,
    record,
    /** The thread's run at this ordinal; `edit` is what its agent does. */
    run: Effect.fn(function* <E>(ordinal: number, edit: Effect.Effect<void, E>) {
      const start = ordinal - 1;
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: start });
      yield* edit;
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: start,
        nodeId,
        capturedAt: createdAt,
      });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId,
        ordinalWithinScope: ordinal,
        appRunOrdinal: ordinal,
        capturedAt: createdAt,
      });
      return { baseline, checkpoint };
    }),
    rewind: (
      checkpoint: Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "ref" | "status">,
    ) => checkpoints.restore({ targets: [{ scope, checkpoint }], scopes: [scope] }),
    clear: checkpoints.clearThreadSnapshots({
      thread: { id: threadId, projectId, worktreePath: null },
      workspaceRoot: root,
      recorded: [],
    }),
  };
});

it.effect("two homes that run the same imported thread rewind to their own start", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const first = yield* openHome("first-home", repository.root);
    const second = yield* openHome("second-home", repository.root);

    yield* repository.write("before the first home's run\n");
    const inFirst = yield* first.run(1, repository.write("first home's agent\n"));
    yield* repository.write("before the second home's run\n");
    const inSecond = yield* second.run(1, repository.write("second home's agent\n"));

    yield* second.rewind(inSecond.baseline);
    assert.deepEqual(yield* repository.read, Array(2).fill("before the second home's run\n"));
    yield* first.rewind(inFirst.checkpoint);
    assert.deepEqual(yield* repository.read, Array(2).fill("first home's agent\n"));
    yield* first.rewind(inFirst.baseline);
    assert.deepEqual(yield* repository.read, Array(2).fill("before the first home's run\n"));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("clearing a deleted thread in one home keeps the other home's snapshots", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const { root, nested, git } = repository;
    const first = yield* openHome("first-home", root);
    const second = yield* openHome("second-home", root);
    const oldPrefix = yield* first.refs.legacyScopePrefix(first.scope.id);
    const at = (name: string) => `${oldPrefix}/${name}`;

    yield* repository.write("first home\n");
    yield* first.run(1, repository.write("first home's agent\n"));
    // Left by the first home before names carried it, and by a rewind of its that failed.
    for (const cwd of [root, nested]) {
      for (const name of ["ordinal/0", "ordinal/7", "ordinal/8", "pre-rewind"])
        yield* git(cwd, ["update-ref", at(name), "HEAD"]);
      yield* git(cwd, [
        "update-ref",
        `${yield* first.refs.scopePrefix(first.scope.id)}/pre-rewind`,
        "HEAD",
      ]);
    }
    const kept = [yield* repository.refs(root), yield* repository.refs(nested)];

    // The second home's own: old names it has rows for, new names, and a failed rewind.
    for (const cwd of [root, nested]) {
      yield* git(cwd, ["update-ref", at("ordinal/1"), "HEAD"]);
      yield* git(cwd, [
        "update-ref",
        `${yield* second.refs.scopePrefix(second.scope.id)}/pre-rewind`,
        "HEAD",
      ]);
    }
    yield* second.record({
      ordinalWithinScope: 1,
      status: "ready",
      ref: `${at("ordinal/1")}` as OrchestrationV2Checkpoint["ref"],
    });
    // A failed capture records a name it never wrote, so ordinal 7 is still the first home's.
    yield* second.record({
      ordinalWithinScope: 7,
      status: "error",
      ref: `${at("ordinal/7")}` as OrchestrationV2Checkpoint["ref"],
    });
    // A rewind marked this failed capture stale.
    yield* second.record({
      ordinalWithinScope: 8,
      status: "stale",
      ref: `${at("ordinal/8")}` as OrchestrationV2Checkpoint["ref"],
    });
    yield* second.run(3, repository.write("second home's agent\n"));

    assert.isTrue(yield* second.clear);
    assert.deepEqual([yield* repository.refs(root), yield* repository.refs(nested)], kept);

    // The thread starts over next to refs it must not take for its start.
    yield* repository.write("edited after the deletion\n");
    const restored = yield* openHome("second-home", root);
    const { baseline } = yield* restored.run(1, repository.write("second agent\n"));
    yield* restored.rewind(baseline);
    assert.deepEqual(yield* repository.read, Array(2).fill("edited after the deletion\n"));
    // Neither did the rewind take the first home's `pre-rewind` for its own, or delete it.
    for (const [index, cwd] of [root, nested].entries())
      assert.includeMembers(yield* repository.refs(cwd), kept[index]!);
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("a thread from before names carried the home goes on from its recorded snapshots", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const { root, git } = repository;
    const home = yield* openHome("home", root);
    const oldPrefix = yield* home.refs.legacyScopePrefix(home.scope.id);
    const oldRef = `${oldPrefix}/ordinal/1` as OrchestrationV2Checkpoint["ref"];

    yield* repository.write("after the first turn\n");
    const store = yield* CheckpointStore.make.pipe(Effect.provide(VcsDriverRegistry.layer));
    yield* store.captureCheckpoint({ cwd: root, checkpointRef: oldRef });
    yield* home.record({ ordinalWithinScope: 1, status: "ready", ref: oldRef });

    yield* repository.write("edited between turns\n");
    const { checkpoint } = yield* home.run(2, repository.write("after the second turn\n"));
    // Compared with the recorded snapshot, which is not taken again under the new name.
    assert.deepEqual(
      checkpoint.files.map((file) => file.path),
      ["file.txt"],
    );
    const own = yield* home.refs.forOrdinal({ scopeId: home.scope.id, ordinalWithinScope: 1 });
    assert.strictEqual(yield* git(root, ["for-each-ref", own]), "");

    yield* home.checkpoints.restore({
      targets: [
        { scope: home.scope, checkpoint: { ordinalWithinScope: 1, status: "ready", ref: oldRef } },
      ],
      scopes: [home.scope],
    });
    assert.deepEqual(yield* repository.read, Array(2).fill("after the first turn\n"));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("rolling back a failed capture keeps the other home's ref of the same old name", () =>
  Effect.gen(function* () {
    const { root, nested, git, refs } = yield* makeRepository;
    const home = yield* openHome("home", root);
    const oldPrefix = yield* home.refs.legacyScopePrefix(home.scope.id);
    const { checkpoint } = yield* home.run(1, Effect.void);
    const old = (ordinal: number) =>
      `${oldPrefix}/ordinal/${ordinal}` as OrchestrationV2Checkpoint["ref"];
    for (const cwd of [root, nested]) {
      yield* git(cwd, ["update-ref", old(2), "HEAD"]);
      yield* git(cwd, ["update-ref", old(3), "HEAD"]);
    }
    yield* home.checkpoints.deleteStaleRefs({
      scope: home.scope,
      checkpoints: [
        // A later turn would take a ref with this home's name for its start, so it always goes.
        { ...checkpoint, status: "error" },
        { ...checkpoint, ordinalWithinScope: 2, ref: old(2), status: "ready" },
        { ...checkpoint, ordinalWithinScope: 3, ref: old(3), status: "error" },
      ],
    });
    for (const cwd of [root, nested]) {
      const left = (yield* refs(cwd)).map((line) => line.split(" ")[0]!);
      assert.include(left, old(3));
      assert.notInclude(left, old(2));
      assert.notInclude(left, checkpoint.ref);
    }
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("rolling back leaves the refs of the home a database was copied from", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const original = yield* openHome("original-home", repository.root);
    const copy = yield* openHome("copied-home", repository.root);
    const { checkpoint } = yield* original.run(1, repository.write("original's agent\n"));
    const before = yield* repository.refs(repository.root);
    yield* copy.checkpoints.deleteStaleRefs({ scope: copy.scope, checkpoints: [checkpoint] });
    assert.deepEqual(yield* repository.refs(repository.root), before);
    yield* original.checkpoints.deleteStaleRefs({
      scope: original.scope,
      checkpoints: [checkpoint],
    });
    assert.lengthOf(yield* repository.refs(repository.root), before.length - 1);
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

/** Why a restore was refused, when it was because another home replaced the snapshot. */
const replacedRef = Effect.fn(function* (
  restore: Effect.Effect<void, CheckpointService.CheckpointServiceV2Error>,
) {
  const error = yield* Effect.flip(restore);
  assert.instanceOf(error, CheckpointService.CheckpointRestoreError);
  assert.instanceOf(error.cause, CheckpointService.CheckpointReplacedError);
  return error.cause.checkpointRef;
});

it.effect("refuses an old-name snapshot that another home has since taken again", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const { root } = repository;
    const home = yield* openHome("home", root);
    const store = yield* CheckpointStore.make.pipe(Effect.provide(VcsDriverRegistry.layer));
    const oldPrefix = yield* home.refs.legacyScopePrefix(home.scope.id);
    const [start, end] = [0, 1].map((ordinalWithinScope) => ({
      ordinalWithinScope,
      status: "ready" as const,
      ref: `${oldPrefix}/ordinal/${ordinalWithinScope}` as OrchestrationV2Checkpoint["ref"],
    })) as [Parameters<typeof home.rewind>[0], Parameters<typeof home.rewind>[0]];

    // The run waited in the queue for hours, so its baseline is far newer than the row says.
    yield* repository.write("before this home's run\n");
    yield* store.captureCheckpoint({ cwd: root, checkpointRef: start.ref });
    yield* repository.date(start.ref, earlier({ days: 3 }));
    yield* home.record(start, { baseline: true, capturedAt: earlier({ days: 4 }) });
    yield* repository.write("this home's agent\n");
    yield* store.captureCheckpoint({ cwd: root, checkpointRef: end.ref });
    yield* repository.date(end.ref, earlier({ days: 3 }));
    yield* home.record(end, { capturedAt: earlier({ days: 3 }) });

    yield* home.rewind(start);
    assert.deepEqual(yield* repository.read, Array(2).fill("before this home's run\n"));
    yield* home.rewind(end);
    assert.deepEqual(yield* repository.read, Array(2).fill("this home's agent\n"));

    // A version that does not name the home runs the same imported thread in another one.
    yield* repository.write("other home's agent\n");
    for (const { ref } of [start, end])
      yield* store.captureCheckpoint({ cwd: root, checkpointRef: ref });
    yield* repository.write("current\n");
    const before = yield* repository.refs(root);
    assert.strictEqual(yield* replacedRef(home.rewind(start)), start.ref);
    assert.strictEqual(yield* replacedRef(home.rewind(end)), end.ref);
    assert.deepEqual(yield* repository.read, Array(2).fill("current\n"));
    assert.deepEqual(yield* repository.refs(root), before);
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("a copied database refuses only the snapshot its original has since taken again", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const original = yield* openHome("original-home", repository.root);
    const copy = yield* openHome("copied-home", repository.root);
    yield* repository.write("before the run\n");
    const { baseline, checkpoint } = yield* original.run(1, repository.write("first answer\n"));
    yield* repository.date(baseline.ref, earlier({ days: 3 }));
    yield* repository.date(checkpoint.ref, earlier({ days: 3 }));
    yield* copy.record(baseline, { baseline: true, capturedAt: earlier({ days: 3 }) });
    yield* copy.record(checkpoint, { capturedAt: earlier({ days: 3 }) });

    yield* copy.rewind(checkpoint);
    assert.deepEqual(yield* repository.read, Array(2).fill("first answer\n"));

    yield* original.rewind(baseline);
    const again = yield* original.run(1, repository.write("second answer\n"));
    assert.strictEqual(again.checkpoint.ref, checkpoint.ref);
    yield* repository.write("current\n");
    assert.strictEqual(yield* replacedRef(copy.rewind(checkpoint)), checkpoint.ref);
    assert.deepEqual(yield* repository.read, Array(2).fill("current\n"));

    yield* copy.rewind(baseline);
    assert.deepEqual(yield* repository.read, Array(2).fill("before the run\n"));
    yield* original.rewind(again.checkpoint);
    assert.deepEqual(yield* repository.read, Array(2).fill("second answer\n"));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect.each([
  {
    name: "its capture waited for the folder",
    baseline: false,
    capturedAt: earlier({ minutes: 50 }),
  },
  {
    name: "no run says when its baseline was due",
    baseline: true,
    capturedAt: earlier({ days: 4 }),
  },
])("restores an old-name snapshot newer than its row when $name", ({ baseline, capturedAt }) =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const home = yield* openHome("home", repository.root);
    const store = yield* CheckpointStore.make.pipe(Effect.provide(VcsDriverRegistry.layer));
    const oldPrefix = yield* home.refs.legacyScopePrefix(home.scope.id);
    const recorded = {
      ordinalWithinScope: 1,
      status: "ready" as const,
      ref: `${oldPrefix}/ordinal/1` as OrchestrationV2Checkpoint["ref"],
    };
    yield* repository.write("after the turn\n");
    yield* store.captureCheckpoint({ cwd: repository.root, checkpointRef: recorded.ref });
    yield* home.record(recorded, { baseline, capturedAt });
    yield* repository.write("current\n");
    yield* home.rewind(recorded);
    assert.deepEqual(yield* repository.read, Array(2).fill("after the turn\n"));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.effect("a turn after a snapshot another home replaced lists what changed since its start", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository;
    const { root, git } = repository;
    const home = yield* openHome("home", root);
    const store = yield* CheckpointStore.make.pipe(Effect.provide(VcsDriverRegistry.layer));
    const recorded = {
      ordinalWithinScope: 1,
      status: "ready" as const,
      ref: `${yield* home.refs.legacyScopePrefix(home.scope.id)}/ordinal/1` as OrchestrationV2Checkpoint["ref"],
    };
    yield* home.record(recorded, { capturedAt: earlier({ days: 3 }) });
    // The other home's turn left the files as this home's next turn will.
    yield* repository.write("the answer\n");
    yield* store.captureCheckpoint({ cwd: root, checkpointRef: recorded.ref });
    yield* repository.write("before the turn\n");

    const { checkpoint } = yield* home.run(2, repository.write("the answer\n"));
    assert.deepEqual(
      checkpoint.files.map((file) => file.path),
      ["file.txt"],
    );

    // A rewind past both turns leaves no start for a later turn of the same number.
    const own = yield* home.refs.forOrdinal({ scopeId: home.scope.id, ordinalWithinScope: 1 });
    assert.notStrictEqual(yield* git(root, ["for-each-ref", own]), "");
    yield* home.checkpoints.deleteStaleRefs({
      scope: home.scope,
      checkpoints: [{ ...checkpoint, ...recorded }, checkpoint],
    });
    assert.strictEqual(yield* git(root, ["for-each-ref", own]), "");
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);
