import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../persistence/Migrations/133_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/136_WorkflowSkippedRuns.ts";
import WorkflowRunIndexesMigration from "../persistence/Migrations/137_WorkflowRunIndexes.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/138_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/141_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/142_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/143_WorkflowRunSubject.ts";
import WorkflowRunReferenceLookupMigration from "../persistence/Migrations/198_WorkflowRunReferenceLookup.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/145_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/172_WorkflowRunResultPreviews.ts";
import WorkflowStepThreadIndexMigration from "../persistence/Migrations/173_WorkflowStepThreadIndex.ts";
import WorkflowRunsByWorkflowIndexMigration from "../persistence/Migrations/174_WorkflowRunsByWorkflowIndex.ts";
import WorkflowExpiryIndexesMigration from "../persistence/Migrations/175_WorkflowExpiryIndexes.ts";
import WorkflowRunningStepIndexMigration from "../persistence/Migrations/176_WorkflowRunningStepIndex.ts";
import WorkflowRunsParentWaitIndexMigration from "../persistence/Migrations/177_WorkflowRunsParentWaitIndex.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/191_WorkflowStepMessage.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/196_WorkflowOpenedRunReceipts.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { KeyValues, layerKeyValues } from "./stepServices.ts";

const withStore = <A, E>(
  use: Effect.Effect<
    A,
    E,
    WorkflowStore.WorkflowStore | MilestoneHub.MilestoneHub | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-store-" });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    const migrated = Layer.effectDiscard(
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunIndexesMigration),
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
        Effect.andThen(WorkflowRunSubjectMigration),
        Effect.andThen(WorkflowRunReferenceLookupMigration),
        Effect.andThen(WorkflowRunTagIndexMigration),
        Effect.andThen(WorkflowRunResultPreviewsMigration),
        Effect.andThen(WorkflowStepThreadIndexMigration),
        Effect.andThen(WorkflowRunsByWorkflowIndexMigration),
        Effect.andThen(WorkflowExpiryIndexesMigration),
        Effect.andThen(WorkflowRunningStepIndexMigration),
        Effect.andThen(WorkflowRunsParentWaitIndexMigration),
        Effect.andThen(WorkflowStepMessageMigration),
        Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      ),
    );
    return yield* Effect.provide(
      use,
      WorkflowStore.layer.pipe(
        Layer.provideMerge(Layer.merge(migrated, MilestoneHub.layer)),
        Layer.provideMerge(database),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect("a run still waits while one of the things it started side by side is out", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "duo",
        version: 1,
        engineTag: "duo@1",
        idempotencyKey: "k",
        input: {},
      });
      // Started again under its key: nothing changed, so nobody is told.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          yield* store.runStarted({
            runId: "r1",
            workflow: "duo",
            version: 1,
            engineTag: "duo@1",
            idempotencyKey: "k",
            input: {},
          });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      const now = Effect.map(store.run("r1"), (run) => [run?.status, run?.detail]);
      yield* store.stepStarted("r1", "left", "agent");
      yield* store.stepStarted("r1", "right", "agent");
      yield* store.stepStarted("r1", "approve", "ask");
      yield* store.runStatus("r1", "waiting", "agent left");

      yield* store.stepEnded("r1", "left", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "agent right"]);

      yield* store.stepEnded("r1", "right", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "approve"]);

      yield* store.stepEnded("r1", "approve", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["running", null]);

      // One of them failed and paused the run: the others ending do not take that back.
      yield* store.stepStarted("r1", "again", "agent");
      yield* store.stepStarted("r1", "beside", "agent");
      yield* store.stepStarted("r1", "later", "wait");
      yield* store.runPaused("r1", "again gave up", true);
      yield* store.stepEnded("r1", "beside", "completed", null);
      yield* store.runResumed("r1");
      yield* store.runStatus("r1", "waiting", "later");
      const paused = yield* store.run("r1");
      assert.deepStrictEqual(
        [paused?.status, paused?.detail, Number(paused?.pauses), Number(paused?.held)],
        ["paused", "again gave up", 1, 1],
      );
      // The sweep's resume is for the pause it read, not for one that came after it.
      assert.isTrue(yield* store.runUnpaused("r1"));
      yield* store.runPaused("r1", "gave up again");
      assert.isFalse(
        yield* store.runUnpaused("r1", { pauses: 1, updatedAt: paused?.updated_at ?? "" }),
      );
      assert.equal((yield* store.run("r1"))?.status, "paused");

      // The sweep's pause is for the state it read, not for a run resumed since.
      assert.isTrue(yield* store.runUnpaused("r1"));
      const seen = yield* store.run("r1");
      const current = {
        pauses: Number(seen?.pauses),
        updatedAt: seen?.updated_at ?? "",
        held: Number(seen?.held),
        status: seen?.status ?? "running",
      };
      yield* TestClock.adjust("1 second");
      yield* store.runUnheld("r1");
      assert.isFalse(yield* store.runPaused("r1", "stale", undefined, current));
      assert.deepStrictEqual(yield* now, ["running", null]);
    }),
  ),
);

it.effect("a key is taken by the first run started under it, whatever its version", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const version of [1, 2]) {
        yield* store.runStarted({
          runId: `r${version}`,
          workflow: "fix",
          version,
          engineTag: `fix@${version}`,
          idempotencyKey: "k",
          input: {},
        });
      }
      assert.isUndefined(yield* store.run("r2"));
      assert.equal((yield* store.runByKey("fix", "k"))?.run_id, "r1");
    }),
  ),
);

it.effect("lists of runs leave out what each run was started with", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const input = { payload: "x".repeat(20_000) };
      yield* store.runStarted({
        runId: "r1",
        workflow: "intake",
        version: 1,
        engineTag: "intake@1",
        idempotencyKey: "k",
        input,
      });
      const listed = [
        ...(yield* store.runs(undefined)),
        ...(yield* store.runs("running")),
        ...(yield* store.runsWhere({ workflow: "intake" })),
      ];
      assert.deepStrictEqual(
        listed.map((row) => [row.run_id, "input_json" in row]),
        [
          ["r1", false],
          ["r1", false],
          ["r1", false],
        ],
      );
      const one = yield* store.run("r1");
      assert.deepStrictEqual(
        one?.input_json === null || one?.input_json === undefined
          ? undefined
          : WorkflowStore.jsonValue(one.input_json),
        input,
      );
    }),
  ),
);

it.effect("keeps each thing a run touched once, with what the latest touch knew", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const issue = { kind: "issue", key: "i1", address: { scope: "me/app", key: "1" } };
      yield* store.referenceNoted("r1", null, {
        ...issue,
        title: "Crash",
        url: "https://x/1",
        state: "open",
      });
      yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
      // A kind the engine has never heard of comes back as it went in.
      const machine = { kind: "machine", key: "m1", address: { id: [1, 2] }, title: "box" };
      yield* store.referenceNoted("r1", "make", machine);
      yield* store.referenceNoted("r1", "fix", {
        ...issue,
        title: "Crash at noon",
        state: "closed",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          // Seen again by a step that already touched it, with nothing new: nobody is told.
          yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      assert.deepStrictEqual(yield* store.references("r1"), [
        {
          ...issue,
          title: "Crash at noon",
          url: "https://x/1",
          state: "closed",
          steps: ["triage", "fix"],
          origin: "trigger",
        },
        { ...machine, url: null, state: null, steps: ["make"], origin: "step" },
      ]);
      assert.deepStrictEqual(yield* store.references("r2"), []);
    }),
  ),
);

it.effect("reads the oldest signal that was not passed over", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const address = { workflow: "gate", channel: "ready" };
      yield* Effect.forEach(["s1", "s2", "s3"], (signalId) =>
        store.mailPut({
          signalId,
          address,
          valueJson: `"${signalId}"`,
          expiresAt: "2999-01-01T00:00:00.000Z",
        }),
      );
      const next = (passed: ReadonlyArray<string>) =>
        store.mailNext([address], new Set(passed)).pipe(Effect.map((mail) => mail?.signalId));
      assert.equal(yield* next([]), "s1");
      assert.equal(yield* next(["s1"]), "s2");
      assert.equal(yield* next(["s2"]), "s1");
      assert.equal(yield* next(["s1", "s2"]), "s3");
      assert.isUndefined(yield* next(["s1", "s2", "s3"]));
    }),
  ),
);

it.effect("finds the runs with an open question of a kind, alone or with another filter", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string, workflow: string) =>
        store.runStarted({
          runId,
          workflow,
          version: 1,
          engineTag: `${workflow}@1`,
          idempotencyKey: runId,
          input: {},
        });
      const ask = (runId: string, name: string, requestJson: string | null) =>
        store.waitOpened({
          runId,
          name,
          workflow: "fix",
          key: undefined,
          token: `${runId}-${name}`,
          schemaJson: "{}",
          requestJson,
          watchJson: null,
          deadline: null,
        });
      yield* start("asks-twice", "fix");
      yield* start("asks-other", "ship");
      yield* start("answered", "fix");
      yield* start("other-kind", "fix");
      yield* start("plain-wait", "fix");
      yield* ask("asks-twice", "a", '{"kind":"approval"}');
      yield* ask("asks-twice", "b", '{"kind":"approval"}');
      yield* ask("asks-other", "a", '{"kind":"approval"}');
      yield* ask("answered", "a", '{"kind":"approval"}');
      yield* ask("other-kind", "a", '{"kind":"input"}');
      yield* ask("plain-wait", "a", null);
      const answer = { expired: false, value: 1 };
      assert.isTrue(
        yield* store.waitSignalled("answered", "a", "answered-a", answer, {
          id: "s1",
          unlessKept: false,
        }),
      );

      const found = (filter: Parameters<typeof store.runsWhere>[0]) =>
        store
          .runsWhere({ kind: "approval", ...filter })
          .pipe(Effect.map((rows) => rows.map((row) => row.run_id).sort()));
      assert.deepStrictEqual(yield* found({}), ["asks-other", "asks-twice"]);
      assert.deepStrictEqual(yield* found({ omitSkippedTopLevel: true }), [
        "asks-other",
        "asks-twice",
      ]);
      assert.deepStrictEqual(yield* found({ workflow: "fix" }), ["asks-twice"]);
      assert.deepStrictEqual(yield* found({ keyPrefix: "asks-o" }), ["asks-other"]);
    }),
  ),
);

it.effect("counts what waits on a person, and finds the run's latest agent thread", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "fix",
          version: 1,
          engineTag: "fix@1",
          idempotencyKey: runId,
          input: {},
        });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 0, active: 0, total: 0 });
      yield* Effect.forEach(["r1", "r2", "r3"], start);
      yield* store.runPaused("r1", "the build failed");
      assert.isTrue(yield* store.runEnded("r3", "completed", null, null));
      // A second ending, such as a cancel that lost the race, is not recorded and says so.
      assert.isFalse(yield* store.runEnded("r3", "cancelled", "late", null));
      assert.equal((yield* store.run("r3"))?.status, "completed");
      // Every run still going, with no list limit: the guard on dropping a version reads this.
      assert.equal((yield* store.unfinished).length, 2);
      yield* store.waitOpened({
        runId: "r2",
        name: "merge",
        workflow: "fix",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Merge?"}',
        watchJson: null,
        deadline: null,
      });
      // A paused run and an open question each wait on someone; a plain wait does not.
      yield* store.waitOpened({
        runId: "r2",
        name: "ci",
        workflow: "fix",
        key: undefined,
        token: "u",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 2, active: 2, total: 3 });

      assert.deepStrictEqual(yield* store.latestThreads(["r1", "r2"]), new Map());
      yield* store.stepStarted("r2", "write", "agent");
      yield* store.stepThread("r2", "write", "thread-1", null, "turn-1");
      yield* store.stepStarted("r2", "review", "agent");
      yield* store.stepThread("r2", "review", "thread-2", "env-b", "turn-2");
      yield* store.stepStarted("r3", "write", "agent");
      yield* store.stepThread("r3", "write", "thread-3", null, "turn-3");
      yield* store.stepStarted("r3", "check", "step");
      assert.deepStrictEqual(
        yield* store.latestThreads(["r1", "r2", "r3", "r2", "missing"]),
        new Map([
          ["r2", { threadId: "thread-2", environmentId: "env-b" }],
          ["r3", { threadId: "thread-3", environmentId: null }],
        ]),
      );
    }),
  ),
);

it.effect("a long step result is cut without leaving half an emoji", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.stepStarted("r1", "write", "step");
      yield* store.stepResult("r1", "write", `${"a".repeat(7_998)}\u{1F680}tail`);
      const [step] = yield* store.steps("r1");
      // The cut is of the JSON text, which opens with a quote.
      assert.equal(WorkflowStore.jsonValue(step?.result_json ?? "null"), `"${"a".repeat(7_998)}…`);
    }),
  ),
);

it.effect("what a long agent step said is cut without leaving half an emoji", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.stepStarted("r1", "write", "agent");
      yield* store.stepResult("r1", "write", null, `${"a".repeat(7_999)}\u{1F680}tail`);
      const [step] = yield* store.steps("r1");
      assert.equal(step?.said, `${"a".repeat(7_999)}…`);
    }),
  ),
);

it.effect("a long failure detail is cut without leaving half an emoji", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "fail",
        version: 1,
        engineTag: "fail@1",
        idempotencyKey: "k",
        input: {},
      });
      yield* store.stepStarted("r1", "work", "step");
      const detail = `${"a".repeat(1_999)}\u{1F680}tail`;
      yield* store.stepEnded("r1", "work", "failed", detail);
      yield* store.runPaused("r1", detail);
      const [step] = yield* store.steps("r1");
      const run = yield* store.run("r1");
      assert.equal(step?.detail, "a".repeat(1_999));
      assert.equal(run?.detail, "a".repeat(1_999));
    }),
  ),
);

it.effect("a long run title is cut without leaving half an emoji", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "titled",
        version: 1,
        engineTag: "titled@1",
        idempotencyKey: "k",
        input: {},
      });
      yield* store.runTitle("r1", `${"a".repeat(199)}\u{1F680}tail`);
      const run = yield* store.run("r1");
      assert.equal(run?.title, "a".repeat(199));
    }),
  ),
);

it.effect("one buffered signal goes to one wait, and a claimed wait keeps what woke it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const open = (runId: string) =>
        Effect.andThen(
          store.runStarted({
            runId,
            workflow: "gate",
            version: 1,
            engineTag: "gate@1",
            idempotencyKey: runId,
            input: {},
          }),
          store.waitOpened({
            runId,
            name: "go",
            workflow: "gate",
            key: "ready",
            token: `token-${runId}`,
            schemaJson: "{}",
            requestJson: null,
            watchJson: null,
            deadline: null,
          }),
        );
      yield* open("r1");
      yield* open("r2");
      // The parts of an address are kept apart: this one is for another workflow's other key.
      yield* store.mailPut({
        signalId: "other",
        address: { workflow: "gate:ready", channel: "x" },
        valueJson: "1",
        expiresAt: "2999-01-01T00:00:00.000Z",
      });
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready:x" }]));

      const s1 = {
        signalId: "s1",
        address: { workflow: "gate", channel: "ready" },
        valueJson: '"yes"',
        expiresAt: "2999-01-01T00:00:00.000Z",
      };
      assert.isTrue(yield* store.mailPut(s1));
      // Sent again while it is kept, it is the same signal: where it goes and what it says stay.
      assert.isFalse(
        yield* store.mailPut({
          ...s1,
          address: { workflow: "gate", channel: "elsewhere" },
          valueJson: '"no"',
        }),
      );
      assert.deepStrictEqual(
        [(yield* store.mailKept("s1"))?.address, (yield* store.mailKept("s1"))?.valueJson],
        [s1.address, s1.valueJson],
      );
      // A wait on a channel takes the oldest signal, sent to the channel or straight to the wait.
      yield* store.mailPut({
        signalId: "later",
        address: { runId: "r1", wait: "go" },
        valueJson: '"no"',
        expiresAt: "2999-01-01T00:00:00.000Z",
      });
      const oldest = yield* store.mailNext([
        { runId: "r1", wait: "go" },
        { workflow: "gate", channel: "ready" },
      ]);
      assert.deepStrictEqual(
        [oldest?.signalId, oldest?.address],
        ["s1", { workflow: "gate", channel: "ready" }],
      );
      const woke = { expired: false, value: "yes" };
      assert.equal(yield* store.mailDeliver(s1, "r1", "go", "token-r1", woke), "delivered");
      // The second wait finds the signal gone and stays open for the next one.
      assert.equal(yield* store.mailDeliver(s1, "r2", "go", "token-r2", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      assert.isTrue(yield* store.signalSeen("s1"));
      // Nor can the id, sent again straight to that wait, claim it: one id wakes one wait.
      assert.isFalse(
        yield* store.waitSignalled("r2", "go", "token-r2", woke, { id: "s1", unlessKept: false }),
      );
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // And a kept copy of an id that already woke a wait straight wakes none: the two sends of a
      // retry that overlapped, one buffered and one delivered.
      yield* store.mailPut(s1);
      assert.equal(yield* store.mailDeliver(s1, "r2", "go", "token-r2", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // It is dropped, so a wait looking through its mail is not handed it again.
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready" }]));
      // A wait that is already claimed takes no second wake.
      assert.equal(
        yield* store.mailDeliver({ ...s1, signalId: "other" }, "r1", "go", "token-r1", woke),
        "claimed",
      );

      // Its wake is redone once the claim has gone unanswered for a while.
      assert.deepStrictEqual(yield* store.waitsToWake, []);
      yield* TestClock.adjust("1 minute");
      const again = yield* store.waitsToWake;
      assert.deepStrictEqual(
        again.map((wait) => [wait.run_id, wait.woke_json]),
        [["r1", JSON.stringify(woke)]],
      );

      // An id is remembered as long as its signal could have been kept, so a sender's retry
      // within a long time to live is still the same signal.
      yield* open("r3");
      const long = {
        signalId: "long",
        address: { runId: "r3", wait: "go" },
        valueJson: '"yes"',
        expiresAt: "1970-01-31T00:00:00.000Z",
      };
      yield* store.mailPut(long);
      assert.equal(yield* store.mailDeliver(long, "r3", "go", "token-r3", woke), "delivered");
      yield* TestClock.adjust("10 days");
      yield* store.mailExpire;
      assert.isTrue(yield* store.signalSeen("long"));
    }),
  ),
);

it.effect.each([999, 1000])("buffered mail with a 1s TTL claimed after %i ms", (elapsed) =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const address = { workflow: "gate", channel: "ready" };
      yield* store.runStarted({
        runId: "r1",
        workflow: address.workflow,
        version: 1,
        engineTag: `${address.workflow}@1`,
        idempotencyKey: "r1",
        input: {},
      });
      yield* store.waitOpened({
        runId: "r1",
        name: "go",
        workflow: address.workflow,
        key: address.channel,
        token: "token",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      yield* store.mailPut({
        signalId: "first",
        address,
        valueJson: "1",
        expiresAt: "1970-01-01T00:00:01.000Z",
      });
      yield* store.mailPut({
        signalId: "second",
        address,
        valueJson: "2",
        expiresAt: "1970-01-01T00:00:02.000Z",
      });
      const selected = yield* store.mailNext([address]);
      assert.equal(selected?.signalId, "first");
      yield* TestClock.adjust(elapsed);
      // A signal passed over by this wait may have expired since the last lookup.
      assert.equal((yield* store.mailNext([address], new Set(["first"])))?.signalId, "second");
      const live = elapsed < 1000;
      assert.deepStrictEqual(
        {
          next: (yield* store.mailNext([address]))?.signalId,
          claim: yield* store.mailDeliver(selected!, "r1", "go", "token", {
            expired: false,
            value: 1,
          }),
          waitOpen: (yield* store.waitAt({ runId: "r1", wait: "go" })) !== undefined,
          receipt: yield* store.signalSeen("first"),
          rowPresent:
            (yield* sql`SELECT 1 FROM workflow_mail WHERE signal_id = 'first'`).length > 0,
        },
        live
          ? { next: "first", claim: "delivered", waitOpen: false, receipt: true, rowPresent: false }
          : { next: "second", claim: "gone", waitOpen: true, receipt: false, rowPresent: true },
      );
      if (live) return;
      // Expired, the id is free before the sweep: kept again, it is another signal, and a wait
      // still holding the copy that ran out cannot spend this one for what that one said.
      const elsewhere = { workflow: "gate", channel: "elsewhere" };
      const again = {
        signalId: "first",
        address: elsewhere,
        valueJson: "3",
        expiresAt: "1970-01-01T00:00:09.000Z",
      };
      assert.isTrue(yield* store.mailPut(again));
      assert.equal(
        yield* store.mailDeliver(selected!, "r1", "go", "token", { expired: false, value: 1 }),
        "gone",
      );
      assert.isDefined(yield* store.waitAt({ runId: "r1", wait: "go" }));
      // Nor can dropping the copy that ran out take this one with it.
      yield* store.mailDelete(selected!);
      assert.deepStrictEqual((yield* store.mailKept("first"))?.address, elsewhere);
      // A straight delivery under the id leaves the wait alone while that copy is the signal.
      const straight = { expired: false, value: 4 };
      assert.isFalse(
        yield* store.waitSignalled("r1", "go", "token", straight, {
          id: "first",
          unlessKept: true,
        }),
      );
      assert.isDefined(yield* store.waitAt({ runId: "r1", wait: "go" }));
      assert.equal(
        yield* store.mailDeliver(again, "r1", "go", "token", { expired: false, value: 3 }),
        "delivered",
      );
    }),
  ),
);

it.effect("a wait taken by a kept signal is announced to watchers", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const address = { workflow: "gate", channel: "ready" };
      yield* store.runStarted({
        runId: "r1",
        workflow: address.workflow,
        version: 1,
        engineTag: `${address.workflow}@1`,
        idempotencyKey: "r1",
        input: {},
      });
      yield* store.waitOpened({
        runId: "r1",
        name: "go",
        workflow: address.workflow,
        key: address.channel,
        token: "token",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      const kept = {
        signalId: "kept",
        address,
        valueJson: "1",
        expiresAt: "1970-01-02T00:00:00.000Z",
      };
      yield* store.mailPut(kept);
      const changes = yield* PubSub.subscribe(store.changes);
      const woke = { expired: false, value: 1 };
      assert.equal(yield* store.mailDeliver(kept, "r1", "go", "token", woke), "delivered");
      assert.deepStrictEqual(yield* PubSub.takeUpTo(changes, 1), ["r1"]);
    }).pipe(Effect.scoped),
  ),
);

it.effect("a wait that opened again is not claimed by what was meant for its last opening", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const address = { runId: "r1", wait: "go" };
      yield* store.runStarted({
        runId: "r1",
        workflow: "gate",
        version: 1,
        engineTag: "gate@1",
        idempotencyKey: "r1",
        input: {},
      });
      yield* store.waitOpened({
        runId: "r1",
        name: "go",
        workflow: "gate",
        key: undefined,
        token: "first",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      const kept = {
        signalId: "kept",
        address,
        valueJson: "1",
        expiresAt: "1970-01-02T00:00:00.000Z",
      };
      yield* store.mailPut(kept);
      yield* store.waitReopened("r1", "go", "second");
      const woke = { expired: false, value: 1 };
      assert.isFalse(
        yield* store.waitSignalled("r1", "go", "first", woke, { id: "late", unlessKept: false }),
      );
      assert.isFalse(yield* store.signalSeen("late"));
      assert.equal(yield* store.mailDeliver(kept, "r1", "go", "first", woke), "claimed");
      assert.equal((yield* store.waitAt(address))?.token, "second");
      assert.equal(yield* store.mailDeliver(kept, "r1", "go", "second", woke), "delivered");
    }),
  ),
);

it.effect("tells the milestone hub of each run and question transition once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const hub = yield* MilestoneHub.MilestoneHub;
      const start = {
        runId: "r1",
        workflow: "review",
        version: 1,
        engineTag: "review@1",
        idempotencyKey: "k",
        input: {},
      };
      const ask = (name: string, request: Schema.Json) =>
        store.waitOpened({
          runId: "r1",
          name,
          workflow: "review",
          key: undefined,
          token: `token-${name}`,
          schemaJson: "{}",
          requestJson: WorkflowStore.jsonText(request),
          watchJson: null,
          deadline: null,
        });
      yield* store.runStarted(start);
      yield* store.runStarted(start);
      yield* store.stepStarted("r1", "approve", "ask");
      yield* ask("approve", { title: "Ship it?" });
      yield* ask("approve", { title: "Ship it?" });
      // A wait nobody is asked is no question.
      yield* store.waitOpened({
        runId: "r1",
        name: "checks",
        workflow: "review",
        key: undefined,
        token: "token-checks",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      const answer = { choice: "No", reason: "Needs changes" };
      yield* store.waitSignalled("r1", "approve", "token-approve", {
        expired: false,
        value: answer,
      });
      yield* store.waitSignalled("r1", "approve", "token-approve", {
        expired: false,
        value: false,
      });
      yield* store.waitSignalled("r1", "checks", "token-checks", { expired: false, value: null });
      yield* ask("later", {});
      yield* store.waitSignalled("r1", "later", "token-later", { expired: true, value: null });
      yield* ask("last", { title: "Anything else?" });
      yield* store.runPaused("r1", "agent failed");
      yield* store.runPaused("r1", "agent failed again");
      yield* store.runUnpaused("r1");
      yield* store.runUnpaused("r1");
      // A run another run invoked is muted unless asked for, as a subagent's thread is.
      yield* store.runStarted({
        ...start,
        runId: "r2",
        idempotencyKey: "child",
        parent: { runId: "r1", wait: "child" },
      });
      // A fresh hub after restart has no memory of the earlier resolution events.
      const afterRestart = yield* Effect.gen(function* () {
        const restarted = yield* WorkflowStore.make;
        const freshHub = yield* MilestoneHub.MilestoneHub;
        yield* restarted.runEnded("r1", "cancelled", "stopped by a person", null);
        const [step] = yield* restarted.steps("r1");
        assert.equal(step?.result_json, WorkflowStore.jsonText(answer));
        return (yield* freshHub.recent()).events;
      }).pipe(Effect.provide(Layer.fresh(MilestoneHub.layer)));
      yield* store.runEnded("r1", "completed", null, null);
      // An ended run opens no wait: it would claim channel mail meant for a live run.
      yield* ask("too late", { title: "Still there?" });
      assert.isUndefined(yield* store.waitAt({ runId: "r1", wait: "too late" }));

      assert.notInclude(
        (yield* hub.recent()).events.map((event) => event.workflowRunId),
        "r2",
      );
      const { events } = yield* hub.recent({ filter: { includeSubagentChildren: true } });
      assert.deepStrictEqual(
        [...events, ...afterRestart].map((event): unknown => {
          const { id: _id, occurredAt: _at, ...rest } = event;
          return rest;
        }),
        [
          { type: "workflow.run_started" },
          { type: "workflow.needs_input", step: "approve", question: "Ship it?" },
          { type: "workflow.input_resolved", step: "approve", resolution: "answered" },
          { type: "workflow.needs_input", step: "later", question: "later" },
          { type: "workflow.input_resolved", step: "later", resolution: "expired" },
          { type: "workflow.needs_input", step: "last", question: "Anything else?" },
          { type: "workflow.run_paused", reason: "agent failed" },
          { type: "workflow.run_resumed" },
          {
            type: "workflow.run_started",
            isSubagentChild: true,
            workflowRunId: "r2",
            runTitle: "review child",
            parentWorkflowRunId: "r1",
          },
          { type: "workflow.input_resolved", step: "last", resolution: "cancelled" },
          { type: "workflow.run_ended", outcome: "cancelled", detail: "stopped by a person" },
        ].map((news) => ({
          projectId: null,
          threadId: null,
          parentThreadId: null,
          actor: { type: "system" },
          isSubagentChild: false,
          workflowRunId: "r1",
          workflow: "review",
          runTitle: "review k",
          parentWorkflowRunId: null,
          ...news,
        })),
      );
    }),
  ),
);

const started = (
  store: WorkflowStore.WorkflowStore["Service"],
  runId: string,
  workflow = "intake",
  parent?: WorkflowStore.RunParent,
) =>
  Effect.andThen(
    TestClock.adjust("1 second"),
    store.runStarted({
      runId,
      workflow,
      version: 1,
      engineTag: `${workflow}@1`,
      idempotencyKey: runId,
      input: { body: "a webhook payload" },
      parent,
    }),
  );

it.effect("a skipped top-level run drops the input it started with; other ends keep theirs", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* started(store, "skipped");
      yield* started(store, "stopped");
      yield* started(store, "child", "intake", { runId: "stopped", wait: "w" });
      yield* store.runEnded("skipped", "skipped", "only a ping", null);
      yield* store.runEnded("stopped", "stopped", "no need", null);
      yield* store.runEnded("child", "skipped", "nothing to do", null);
      const input = (runId: string) => Effect.map(store.run(runId), (run) => run?.input_json);
      assert.isNull(yield* input("skipped"));
      assert.isNotNull(yield* input("stopped"));
      assert.isNotNull(yield* input("child"));
    }),
  ),
);

it.effect("keeps each workflow's latest skipped runs and deletes older ones with their steps", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const skipped = Effect.fnUntraced(function* (runId: string, workflow = "intake") {
        yield* started(store, runId, workflow);
        yield* store.stepStarted(runId, "look", "step");
        yield* store.stepEnded(runId, "look", "completed", null);
        yield* store.runEnded(runId, "skipped", "only a ping", null);
        yield* store.enginePruned(runId);
      });
      for (const n of [1, 2, 3, 4]) yield* skipped(`old${n}`);
      // Not deleted: it did something, its journal is still kept, or it invoked a run.
      yield* started(store, "done");
      yield* store.runEnded("done", "completed", null, null);
      yield* store.enginePruned("done");
      yield* started(store, "journaled");
      yield* store.runEnded("journaled", "skipped", "only a ping", null);
      yield* skipped("parent");
      yield* started(store, "invoked", "intake", { runId: "parent", wait: "w" });
      for (const n of [1, 2]) yield* skipped(`new${n}`);
      yield* skipped("other", "sweep");

      // A small batch leaves the rest to the next sweep.
      assert.equal(yield* store.pruneSkipped(2, 3), 3);
      assert.equal(yield* store.pruneSkipped(2, 100), 1);
      assert.equal(yield* store.pruneSkipped(2, 100), 0);

      const left = (yield* store.runs(undefined)).map((run) => run.run_id).toSorted();
      assert.deepStrictEqual(left, [
        "done",
        "invoked",
        "journaled",
        "new1",
        "new2",
        "other",
        "parent",
      ]);
      assert.deepStrictEqual(yield* store.steps("old1"), []);
      assert.equal((yield* store.steps("new1")).length, 1);

      // Keeping none deletes every skipped run the rules allow, in every workflow.
      assert.equal(yield* store.pruneSkipped(0, 100), 3);
      assert.deepStrictEqual((yield* store.runs(undefined)).map((run) => run.run_id).toSorted(), [
        "done",
        "invoked",
        "journaled",
        "parent",
      ]);
    }),
  ),
);

it.effect("prunes past the kept number when runs share a start time, and tells watchers once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      // A webhook burst: every run starts in the same instant.
      for (const runId of ["a", "b", "c", "d"]) {
        yield* store.runStarted({
          runId,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: runId,
          input: {},
        });
        yield* store.runEnded(runId, "skipped", "only a ping", null);
        yield* store.enginePruned(runId);
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          assert.equal(yield* store.pruneSkipped(2, 100), 2);
          assert.equal(yield* PubSub.remaining(told), 1);
          assert.equal(yield* store.pruneSkipped(2, 100), 0);
          assert.equal(yield* PubSub.remaining(told), 1);
        }),
      );
      assert.deepStrictEqual((yield* store.runs(undefined)).map((run) => run.run_id).toSorted(), [
        "c",
        "d",
      ]);
    }),
  ),
);

it.effect("tells watchers of the deletions that committed when a later workflow's fails", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const [runId, workflow] of [
        ["a1", "a"],
        ["b1", "b"],
      ] as const) {
        yield* started(store, runId, workflow);
        yield* store.runEnded(runId, "skipped", "only a ping", null);
        yield* store.enginePruned(runId);
      }
      yield* sql`
        CREATE TRIGGER refuse_b BEFORE DELETE ON workflow_runs WHEN OLD.workflow = 'b'
        BEGIN SELECT RAISE(ABORT, 'refused'); END
      `;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          const exit = yield* Effect.exit(store.pruneSkipped(0, 100));
          assert.isTrue(Exit.isFailure(exit));
          assert.equal(yield* PubSub.remaining(told), 1);
        }),
      );
      assert.deepStrictEqual(
        (yield* store.runs(undefined)).map((run) => run.run_id),
        ["b1"],
      );
    }),
  ),
);

it.effect("reads that run on every change or sweep do not read every run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const [index, status] of ["skipped", "skipped", "completed", "running"].entries()) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        if (status !== "running") yield* store.runEnded(`r${index}`, status as never, null, null);
      }
      yield* store.runTags("r2", ["pr"]);
      const reads = {
        list: store.runs(undefined),
        listOfStatus: store.runs("skipped"),
        listOfWorkflow: store.runsWhere({ workflow: "intake" }),
        listOfWorkflowStatus: store.runsWhere({ workflow: "intake", status: "completed" }),
        listOfKeys: store.runsWhere({ workflow: "intake", keyPrefix: "hook:" }),
        listOfStatusTag: store.runsWhere({ status: "completed", tag: "pr" }),
        listPage: store.runsWhere({ workflow: "intake", before: "r2", limit: 1 }),
        listQuestionPage: store.runsWhere({ kind: "review", before: "r2", limit: 1 }),
        counts: store.counts,
        unfinished: store.unfinished,
        untold: store.untold,
        waitsToWake: store.waitsToWake,
        pruneSkipped: store.pruneSkipped(1, 100),
      };
      const plans: Record<string, ReadonlyArray<string>> = {};
      for (const [name, read] of Object.entries(reads)) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* (read as Effect.Effect<unknown>).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        plans[name] = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((plan) => plan.map((row) => row.detail));
      }
      for (const [name, plan] of Object.entries(plans)) {
        // A scan of an index is fine: a partial one holds only the few rows it is for.
        const scans = plan.filter((detail) => /^SCAN (workflow_runs|c|r)$/.test(detail));
        assert.deepStrictEqual(scans, [], `${name}: ${JSON.stringify(plan)}`);
      }
      // A list of one status comes in index order, with no sort of every run of that status.
      assert.isFalse(
        plans.listOfStatus!.some((detail) => detail.includes("TEMP B-TREE")),
        JSON.stringify(plans.listOfStatus),
      );
      // The sweep stays on one workflow's skipped runs, not every workflow's.
      assert.isTrue(
        plans
          .pruneSkipped!.filter((detail) => /^(SCAN|SEARCH) (workflow_runs|r) /.test(detail))
          .every((detail) => detail.includes("workflow_runs_skipped")),
        JSON.stringify(plans.pruneSkipped),
      );
      // Tags are read from the index, not from each run of the status behind its large input.
      assert.isTrue(
        plans.listOfStatusTag!.some((detail) => detail.includes("workflow_runs_status_tags")),
        JSON.stringify(plans.listOfStatusTag),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ status: "completed", tag: "pr" })).map((run) => run.run_id),
        ["r2"],
      );
      // The list leaves skipped runs to their own index-ordered half.
      assert.isTrue(
        plans.list!.some((detail) => detail.includes("workflow_runs_listed")),
        JSON.stringify(plans.list),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ workflow: "intake", status: "skipped" })).map(
          (run) => run.run_id,
        ),
        ["r1", "r0"],
      );
    }),
  ),
);

it.effect("runsWhere keyPrefix matches keys whose next character is the highest code point", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string, idempotencyKey: string) =>
        store.runStarted({
          runId,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey,
          input: {},
        });
      const maxScalar = String.fromCodePoint(0x10ffff);
      yield* start("a", "case/abc");
      yield* start("b", `case/${maxScalar}tail`);
      yield* start("c", "case0");
      yield* start("max-hit", `${maxScalar}x`);
      yield* start("bmp-hit", `a\uD7FF${maxScalar}`);
      yield* start("bmp-next", "a\uE000");

      const ids = (keyPrefix: string) =>
        Effect.map(store.runsWhere({ keyPrefix }), (rows) => rows.map((row) => row.run_id));

      assert.deepStrictEqual(yield* ids("case/"), ["b", "a"]);
      assert.deepStrictEqual(yield* ids(maxScalar), ["max-hit"]);
      assert.deepStrictEqual(yield* ids("a\uD7FF"), ["bmp-hit"]);
    }),
  ),
);

it.effect("pages of runs, each after the last run of the one before, list every run once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const index of [0, 1, 2, 3, 4]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
      }
      yield* store.runEnded("r2", "completed", null, "answer");
      const rows = yield* store.runsWhere({ workflow: "intake" });
      assert.equal(rows.find((row) => row.run_id === "r2")?.result_json, '"answer"');
      const all = rows.map((run) => run.run_id);
      assert.deepStrictEqual(all.toSorted(), ["r0", "r1", "r2", "r3", "r4"]);
      const paged: Array<string> = [];
      let before: string | undefined;
      while (true) {
        const page = yield* store.runsWhere({
          workflow: "intake",
          before,
          limit: 2,
          omitResult: true,
        });
        assert.isTrue(page.every((run) => run.result_json === null));
        paged.push(...page.map((run) => run.run_id));
        if (page.length < 2) break;
        before = page.at(-1)!.run_id;
      }
      // Runs started in the same instant are still told apart, so none is skipped or repeated.
      assert.deepStrictEqual(paged, all);
    }),
  ),
);

it.effect("a page of finished runs keeps their whole results and leaves skipped ones out", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const report = { summary: "Shipped", log: "x".repeat(5_000) };
      for (const index of [0, 1, 2, 3]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        yield* index === 2
          ? store.runEnded("r2", "skipped", "nothing to do", null)
          : store.runEnded(`r${index}`, "completed", null, report);
      }
      // Previews saved for the live list must not stand in for a result that is asked for.
      yield* store.runs(undefined, "preview");
      const page = (before?: string) =>
        Effect.map(store.runsWhere({ omitSkippedTopLevel: true, before, limit: 2 }), (rows) =>
          rows.map((run) => [run.run_id, JSON.parse(run.result_json!)]),
        );
      assert.deepStrictEqual(yield* page(), [
        ["r3", report],
        ["r1", report],
      ]);
      assert.deepStrictEqual(yield* page("r1"), [["r0", report]]);
    }),
  ),
);

it.effect("a page of one workflow's runs comes in index order, with no sort of all its runs", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const index of [0, 1, 2]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        yield* store.runEnded(`r${index}`, "completed", null, null);
      }
      for (const filter of [
        { workflow: "intake", limit: 25, omitResult: true },
        { workflow: "intake", before: "r2", limit: 25, omitResult: true },
      ]) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.runsWhere(filter).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isFalse(
          plan.some((detail) => detail.includes("TEMP B-TREE")),
          `${JSON.stringify(filter)}: ${JSON.stringify(plan)}`,
        );
      }
    }),
  ),
);

it.effect("the expiry sweep reads only expired mail and receipts, not every one kept", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.mailExpire.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.deepStrictEqual(
        plan.filter((detail) => /^SCAN (workflow_mail|workflow_signals)$/.test(detail)),
        [],
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect(
  "the untold sweep finds each open wait's child by parent and wait, not every sibling",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.untold.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isTrue(
          plan.some((detail) => /^SEARCH c .*\(parent_run_id=\? AND parent_wait=\?\)/.test(detail)),
          JSON.stringify(plan),
        );
      }),
    ),
);

it.effect("the cancel recovery sweep starts from running steps, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.cancelsCutShort("onEnd").pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|r)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
      assert.isTrue(
        plan.some((detail) => detail.includes("workflow_steps_running")),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("the orphan sweep starts from unfinished runs, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.orphans.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|p)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("keeps new runs in start order when the list shares a timestamp", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const runId of ["run-a", "run-c", "run-b"]) {
        yield* store.runStarted({
          runId,
          workflow: "batch",
          version: 1,
          engineTag: "batch@1",
          idempotencyKey: runId,
          input: {},
        });
      }
      // Skipped runs are read apart from the rest, and still belong in start order.
      yield* store.runEnded("run-c", "skipped", "nothing to do", null);
      const listed = yield* store.runs(undefined);
      assert.strictEqual(new Set(listed.map((run) => run.started_at)).size, 1);
      assert.deepStrictEqual(
        listed.map((run) => run.run_id),
        ["run-b", "run-c", "run-a"],
      );
    }),
  ),
);

it("cuts a long detail between grapheme clusters", () => {
  const flag = "\u{1F1FA}\u{1F1F8}";
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1998)}${flag}`), "a".repeat(1998));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}e\u0301`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}\u1000\u102b`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut("a".repeat(2001)), "a".repeat(2000));
});

it.effect("pruning keeps the key of every skipped run it deletes", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const keys = [
        'trigger:intake/["issues","app",[],""]:https://tracker.example/issues/1',
        'trigger:intake/["pullRequests","app",[],""]:https://forge.example/pull/1',
        "trigger:intake/every:60000:1970-01-01T00:01:00.000Z",
        "hook:intake/push:first",
      ];
      for (const key of keys) {
        yield* started(store, key);
        yield* store.runEnded(key, "skipped", "only a ping", null);
        yield* store.enginePruned(key);
      }
      assert.equal(yield* store.pruneSkipped(0, 100), keys.length);
      assert.deepStrictEqual(yield* store.runs(undefined), []);
      assert.deepStrictEqual(yield* Effect.forEach(keys, (key) => store.runSeen("intake", key)), [
        true,
        true,
        true,
        true,
      ]);
    }),
  ),
);

it.effect("store key prefixes match keys whose next character is the highest code point", () =>
  withStore(
    Effect.gen(function* () {
      const keyValues = yield* KeyValues;
      const maxScalar = String.fromCodePoint(0x10ffff);
      for (const key of ["case/abc", `case/${maxScalar}tail`, "case0", `${maxScalar}x`]) {
        yield* keyValues.set(key, "1");
      }
      const keys = (prefix: string) =>
        Effect.map(keyValues.list(prefix), (rows) => rows.map((row) => row.key));

      assert.deepStrictEqual(yield* keys("case/"), ["case/abc", `case/${maxScalar}tail`]);
      assert.deepStrictEqual(yield* keys(maxScalar), [`${maxScalar}x`]);
      assert.include(yield* keys(""), `${maxScalar}x`);
    }).pipe(Effect.provide(layerKeyValues)),
  ),
);
it.effect("a run waiting on a question is listed however many runs started after it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "ask",
          version: 1,
          engineTag: "ask@1",
          idempotencyKey: runId,
          input: {},
        });
      yield* start("paused");
      yield* store.runPaused("paused", "retry");
      yield* start("old");
      yield* store.runStatus("old", "waiting", "waiting on you");
      yield* store.waitOpened({
        runId: "old",
        name: "approve",
        workflow: "ask",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Ship it?"}',
        watchJson: null,
        deadline: null,
      });
      for (let index = 0; index < 500; index++) {
        yield* TestClock.adjust("1 second");
        yield* start(`new-${index}`);
        yield* store.runEnded(`new-${index}`, "completed", null, null);
      }
      assert.deepStrictEqual(
        (yield* store.requests).map((wait) => wait.run_id),
        ["old"],
      );
      // Needs you lists the open questions of the runs it is sent; one it is not sent is lost.
      const listed = new Set((yield* store.runs(undefined, "preview")).map((run) => run.run_id));
      assert.isTrue(listed.has("old"));
      assert.isTrue(listed.has("paused"));
      assert.lengthOf(yield* store.runs(undefined), 500);
    }),
  ),
);

it.effect("the list holds only the newest runs waiting on you, and counts them all", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (let index = 0; index <= WorkflowStore.WAITING_LISTED; index++) {
        yield* TestClock.adjust("1 second");
        yield* store.runStarted({
          runId: `paused-${index}`,
          workflow: "ask",
          version: 1,
          engineTag: "ask@1",
          idempotencyKey: `paused-${index}`,
          input: {},
        });
        yield* store.runPaused(`paused-${index}`, "gave up", true);
      }
      const listed = new Set((yield* store.runs(undefined, "preview")).map((run) => run.run_id));
      assert.strictEqual(listed.size, WorkflowStore.WAITING_LISTED);
      assert.isFalse(listed.has("paused-0"));
      assert.deepStrictEqual(yield* store.waitingOnPerson, {
        runs: WorkflowStore.WAITING_LISTED + 1,
        questions: 0,
      });
    }),
  ),
);

it.effect("cancelling steps keeps the pool name in the queue step", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "queued",
        workflow: "release",
        version: 1,
        engineTag: "release@1",
        idempotencyKey: "queued",
        input: {},
      });
      yield* store.stepStarted("queued", "queue", "queue");
      yield* store.stepDetail("queued", "queue", "builders");
      yield* store.stepStarted("queued", "work", "step");
      yield* store.stepsCancelled("queued", "onEnd", [], true);
      const steps = yield* store.steps("queued");
      assert.deepInclude(
        steps.map(({ name, status, detail }) => ({ name, status, detail })),
        {
          name: "queue",
          status: "failed",
          detail: "builders",
        },
      );
      assert.deepInclude(
        steps.map(({ name, status, detail }) => ({ name, status, detail })),
        {
          name: "work",
          status: "failed",
          detail: "cancelled",
        },
      );
    }),
  ),
);

it.effect("requests sort by run and name when opened at the same time", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const runId of ["b", "a"]) {
        yield* store.runStarted({
          runId,
          workflow: "ask",
          engineTag: "ask@1",
          version: 1,
          idempotencyKey: runId,
          input: {},
        });
        for (const name of ["😀", "\uE000"]) {
          yield* store.waitOpened({
            runId,
            name,
            workflow: "ask",
            token: `${runId}/${name}`,
            key: undefined,
            schemaJson: "{}",
            requestJson: "{}",
            watchJson: null,
            deadline: null,
          });
        }
      }
      const rows = yield* store.requests;
      assert.equal(new Set(rows.map((row) => row.opened_at)).size, 1);
      assert.deepStrictEqual(
        rows.map((row) => [row.run_id, row.name]),
        [
          ["a", "\uE000"],
          ["a", "😀"],
          ["b", "\uE000"],
          ["b", "😀"],
        ],
      );
    }),
  ),
);
