import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as NodeSqlite from "node:sqlite";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  encodeThreadHistoryCursor,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
} from "./threadHistoryPaging.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const layerTest = Layer.mergeAll(
  ProjectionReplay.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ),
    ),
  ),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const sourceId = ThreadId.make("thread:unknown-items:source");
const forkId = ThreadId.make("thread:unknown-items:fork");
const at = (seconds: number) =>
  DateTime.add(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"), { seconds });
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const thread = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId: ProjectId.make("project:unknown-items"),
  title: "Unknown items",
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: at(0),
  updatedAt: at(0),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const run = (
  threadId: ThreadId,
  ordinal: number,
  status: OrchestrationV2Run["status"] = "completed",
): OrchestrationV2Run => ({
  id: RunId.make(`run:${threadId}:${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${threadId}:${ordinal}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: at(ordinal * 10),
  startedAt: status === "queued" ? null : at(ordinal * 10),
  completedAt: status === "queued" ? null : at(ordinal * 10 + 5),
  checkpointId: null,
  contextHandoffId: null,
});

const itemBase = (threadId: ThreadId, name: string, runId: RunId | null, ordinal: number) => ({
  id: TurnItemId.make(`item:${threadId}:${name}`),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: at(1),
  completedAt: at(1),
  updatedAt: at(1),
});

/** Each run: a prompt, a few commands, and a reply. */
const runItems = (
  threadId: ThreadId,
  ordinal: number,
  queued = false,
): ReadonlyArray<OrchestrationV2TurnItem> => {
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  const first = ordinal * 1_000;
  return [
    {
      ...itemBase(threadId, `${ordinal}:prompt`, runId, first),
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message:${threadId}:${ordinal}`),
      inputIntent: queued ? "queued_turn" : "turn_start",
      text: `needle prompt ${ordinal}`,
      attachments: [],
    },
    ...(queued
      ? []
      : [
          ...Array.from({ length: 8 }, (_, index) => ({
            ...itemBase(threadId, `${ordinal}:command:${index}`, runId, first + 10 + index * 10),
            type: "command_execution" as const,
            input: `echo ${index}`,
            output: "done",
            exitCode: 0,
          })),
          {
            ...itemBase(threadId, `${ordinal}:reply`, runId, first + 100),
            type: "assistant_message" as const,
            messageId: MessageId.make(`reply:${threadId}:${ordinal}`),
            text: `needle reply ${ordinal}`,
            streaming: false,
          },
        ]),
  ];
};

const event = (
  type: OrchestrationV2DomainEvent["type"],
  threadId: ThreadId,
  id: string,
  payload: object,
) =>
  ({
    id: EventId.make(`event:${type}:${id}`),
    type,
    threadId,
    occurredAt: at(1),
    payload,
  }) as OrchestrationV2DomainEvent;

const unknownPayload = (
  threadId: ThreadId,
  name: string,
  runId: RunId | null,
  ordinal: number,
  status: string,
) =>
  encodeJson({
    ...itemBase(threadId, name, runId, ordinal),
    startedAt: "2026-01-01T00:00:01.000Z",
    completedAt: null,
    updatedAt: "2026-01-01T00:00:01.000Z",
    status,
    type: "feedback_request",
    title: "How did this go?",
  });

/** Writes a row the way another build did: this one has no code that can. */
const insertUnknownItem = Effect.fn("insertUnknownItem")(function* (
  threadId: ThreadId,
  name: string,
  runId: RunId | null,
  ordinal: number,
  status = "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${`item:${threadId}:${name}`}, ${threadId}, ${runId}, ${ordinal}, 'feedback_request',
      ${status}, '2026-01-01T00:00:01.000Z',
      ${unknownPayload(threadId, name, runId, ordinal, status)})`;
});

const ROLLED_BACK = 5;
/** Enough rows for a jump far back to load a page of its own. */
const RUNS = 125;
/** Enough rows for the fork to page through its own history before its source's. */
const FORK_RUNS = 60;
const QUEUED = RUNS + 1;

const seed = Effect.fn("seed")(function* (withUnknown: boolean) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('project:unknown-items', 'Project', '/tmp/unknown-items', '[]',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
  const apply = (type: OrchestrationV2DomainEvent["type"], id: ThreadId, payload: { id: string }) =>
    store.apply(event(type, id, payload.id, payload));
  yield* apply("thread.created", sourceId, thread(sourceId));
  for (let ordinal = 1; ordinal <= QUEUED; ordinal += 1) {
    const status =
      ordinal === QUEUED ? "queued" : ordinal === ROLLED_BACK ? "rolled_back" : "completed";
    yield* apply("run.created", sourceId, run(sourceId, ordinal, status));
    for (const item of runItems(sourceId, ordinal, status === "queued"))
      yield* apply("turn-item.updated", sourceId, item);
  }
  yield* apply(
    "thread.created",
    forkId,
    thread(forkId, {
      createdAt: at(1_000),
      lineage: {
        parentThreadId: sourceId,
        relationshipToParent: "fork",
        rootThreadId: sourceId,
      },
      forkedFrom: {
        type: "run",
        threadId: sourceId,
        runId: RunId.make(`run:${sourceId}:8`),
      },
    }),
  );
  for (let ordinal = 1; ordinal <= FORK_RUNS; ordinal += 1) {
    const status = ordinal === ROLLED_BACK ? "rolled_back" : "completed";
    yield* apply("run.created", forkId, run(forkId, ordinal, status));
    for (const item of runItems(forkId, ordinal)) yield* apply("turn-item.updated", forkId, item);
  }
  if (!withUnknown) return;
  yield* insertUnknownItem(sourceId, "unknown:runless", null, 1);
  for (let ordinal = 1; ordinal <= QUEUED; ordinal += 1) {
    const runId = RunId.make(`run:${sourceId}:${ordinal}`);
    // Between the prompt and the work, inside the work, and after the reply.
    for (const offset of [5, 35, 900])
      yield* insertUnknownItem(
        sourceId,
        `unknown:${ordinal}:${offset}`,
        runId,
        ordinal * 1_000 + offset,
        offset === 900 ? "waiting" : "completed",
      );
  }
  yield* insertUnknownItem(forkId, "unknown:fork", RunId.make(`run:${forkId}:1`), 1_950);
});

/** Everything the store shows of the two threads. */
const readEverything = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const reads: Record<string, unknown> = {};
  const shells = yield* store.getShellSnapshot();
  for (const threadId of [sourceId, forkId]) {
    const read = (name: string, value: unknown) => {
      reads[`${threadId} ${name}`] = value;
    };
    read("projection", yield* store.getThreadProjection(threadId));
    read("shell", yield* store.getThreadShell(threadId));
    const shell = shells.threads.find((candidate) => candidate.id === threadId);
    read("listed shell", shell);
    read("records", yield* store.getThreadRecords(threadId, ["runs", "turnItems"]));
    read("recovery", yield* store.getRuntimeRecoveryProjection(threadId));
    read("handoff", yield* store.getHandoffItems(threadId));
    read("turn start history", yield* store.getTurnStartHistory(threadId));
    for (const ordinal of [1, 8])
      read(
        `turn start ${ordinal}`,
        yield* store.getTurnStartContext(threadId, RunId.make(`run:${threadId}:${ordinal}`)),
      );
    read("search", yield* store.searchThread({ threadId, query: "needle", index: 3 }));

    const whole = yield* store.getTimelinePage(threadId, {
      view: "activity",
      limit: 5_000,
      afterPosition: -1,
    });
    read("timeline", whole);
    // The list, the timeline and the projection must count the same rows.
    assert.equal(whole.totalItems, whole.items.length);
    assert.equal(shell?.visibleItemCount, whole.totalItems);
    const wholeIds = whole.items.map((row) => row.sourceItemId);
    assert.equal(new Set(wholeIds).size, wholeIds.length);
    for (const source of [sourceId, forkId])
      assert.notInclude(wholeIds, `item:${source}:${ROLLED_BACK}:reply`);
    for (const view of ["activity", "messages"] as const) {
      for (const limit of [7, 100]) {
        const pages = [];
        let afterPosition = -1;
        while (true) {
          const page = yield* store.getTimelinePage(threadId, { view, limit, afterPosition });
          pages.push(page);
          if (!page.hasMore) break;
          afterPosition = page.items.at(-1)!.position;
        }
        if (view === "activity")
          assert.deepEqual(
            pages.flatMap((page) => page.items),
            whole.items,
          );
        read(`${view} pages of ${limit}`, pages);
        read(
          `${view} last ${limit}`,
          yield* store.getTimelinePage(threadId, {
            view,
            limit,
            beforePosition: Number.POSITIVE_INFINITY,
          }),
        );
      }
    }

    for (const rowLimit of [1, 10, 50])
      for (const deferWork of [false, true])
        for (const userTurnLimit of [undefined, 2])
          read(
            `window ${rowLimit} ${deferWork} ${userTurnLimit}`,
            yield* store.getThreadSnapshotWindow(threadId, { rowLimit, deferWork, userTurnLimit }),
          );
    const last = whole.items.at(-1)!;
    const end = encodeThreadHistoryCursor({
      snapshotSequence: 0,
      sourceThreadId: last.sourceThreadId,
      sourceItemId: last.sourceItemId,
      position: last.position,
      ordinal: last.item.ordinal,
    });
    const jump = yield* store.getThreadHistoryPage(
      threadId,
      end,
      `message:${sourceId}:2`,
      false,
      "detached",
    );
    if (threadId === sourceId) assert.isTrue(jump.detached);
    read("history jump", jump);
    for (const mode of [undefined, "deferred"] as const) {
      const pages = [];
      let cursor: string | null = end;
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
          threadId,
          cursor,
          undefined,
          false,
          mode,
        );
        pages.push(page);
        cursor = page.nextCursor;
      }
      assert.isAbove(pages.length, 1);
      // Joined, the pages are everything before the cursor: nothing lost, repeated or moved.
      assert.deepEqual(
        pages.toReversed().flatMap((page) => page.items.map((row) => row.sourceItemId)),
        wholeIds.slice(0, -1),
      );
      read(`history ${mode}`, pages);
    }
  }
  return reads;
});

it.effect("reads show a thread as if its items of unknown types were not there", () =>
  Effect.gen(function* () {
    const read = (withUnknown: boolean) =>
      seed(withUnknown).pipe(Effect.andThen(readEverything), Effect.provide(layerTest));
    const expected = yield* read(false);
    const actual = yield* read(true);
    for (const [name, value] of Object.entries(expected))
      assert.deepEqual(actual[name], value, name);
  }),
);

it.effect("reading an older page costs the same however much history lies below it", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* seed(false);
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const cursorRun = 100;
    const read = Effect.gen(function* () {
      for (const mode of [undefined, "deferred"] as const)
        yield* store.getThreadHistoryPage(
          sourceId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: sourceId,
            sourceItemId: TurnItemId.make(`item:${sourceId}:${cursorRun}:prompt`),
            // Runs before it hold ten rows each, and one of them is rolled back.
            position: (cursorRun - 2) * 10,
            ordinal: cursorRun * 1_000,
          }),
          undefined,
          false,
          mode,
        );
      yield* store.getTimelinePage(sourceId, { view: "activity", limit: 20, afterPosition: 900 });
    }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    yield* read;

    const file = "file:/older-page-steps?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(file);
    yield* sql`VACUUM INTO ${file}`;
    const bind = (params: ReadonlyArray<unknown>) => params as Array<NodeSqlite.SQLInputValue>;
    const windows = statements.filter(
      // Reads by run ID join their list as `wanted`; only the window seeks by ordinal.
      ([query]) => query.includes("item.inline_work_output >= 0") && !query.includes("wanted"),
    );
    assert.isNotEmpty(windows);
    for (const [query, params] of windows) {
      const plan = copy.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bind(params));
      assert.include(
        plan.map((row) => row.detail).join("\n"),
        "SEARCH item USING COVERING INDEX orchestration_v2_projection_turn_items_window_ordinal_idx",
      );
    }
    const counts = statements.filter(([query]) => query.includes("ordinal_buckets"));
    assert.isNotEmpty(counts);
    const countSteps = () =>
      counts.reduce((steps, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...bind(params));
        return steps + statement.stat("vmStep");
      }, 0);
    const steps = countSteps();
    // Ten more rows in each older run change the counts, not the work of counting.
    copy.exec(`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      SELECT turn_item_id || ':copy', thread_id, run_id, ordinal, type, status, updated_at,
        payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = '${sourceId}' AND ordinal < 40000
    `);
    assert.equal(countSteps(), steps);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("folded work ends at its own last row, not at an unknown item beside it", () =>
  Effect.gen(function* () {
    const commands = THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT + 1;
    const runId = RunId.make(`run:${sourceId}:1`);
    const last = 1_000 + commands;
    const read = (withUnknown: boolean) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const apply = (type: OrchestrationV2DomainEvent["type"], payload: { id: string }) =>
          store.apply(event(type, sourceId, payload.id, payload));
        yield* apply("thread.created", thread(sourceId));
        for (const ordinal of [1, 2]) yield* apply("run.created", run(sourceId, ordinal));
        const [prompt, command] = runItems(sourceId, 1);
        yield* apply("turn-item.updated", prompt!);
        for (let index = 1; index <= commands; index += 1)
          yield* apply("turn-item.updated", {
            ...command!,
            id: TurnItemId.make(`item:${sourceId}:command:${index}`),
            ordinal: 1_000 + index,
          } as OrchestrationV2TurnItem);
        for (const item of runItems(sourceId, 2)) yield* apply("turn-item.updated", item);
        // Its id sorts after the command's on the same ordinal.
        if (withUnknown) yield* insertUnknownItem(sourceId, "unknown", runId, last);

        const window = yield* store.getThreadSnapshotWindow(sourceId, {
          rowLimit: 50,
          deferWork: true,
          userTurnLimit: 2,
        });
        const folded = window.projection.turnItems.flatMap((item) => item.deferredWork ?? []);
        assert.lengthOf(folded, 1);
        const first = window.projection.turnItems.find((item) => item.deferredWork !== undefined)!;
        const work = yield* store.getThreadHistoryPage(
          sourceId,
          folded[0]!.cursor,
          first.id,
          false,
          "work",
        );
        assert.equal(work.items.at(-1)?.sourceItemId, `item:${sourceId}:command:${commands}`);
        return { window, work };
      }).pipe(Effect.provide(layerTest));
    assert.deepEqual(yield* read(true), yield* read(false));
  }),
);

it.effect("a fork's inherited window ends where it ends without the source's unknown items", () =>
  Effect.gen(function* () {
    const inheritedWindow = (runOrdinal: number, unknownOrdinal?: number) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const apply = (
          type: OrchestrationV2DomainEvent["type"],
          id: ThreadId,
          payload: { id: string },
        ) => store.apply(event(type, id, payload.id, payload));
        yield* apply("thread.created", sourceId, thread(sourceId, { historyOrigin: "v1_import" }));
        for (const ordinal of [1, 2]) yield* apply("run.created", sourceId, run(sourceId, ordinal));
        for (const item of runItems(sourceId, 1)) yield* apply("turn-item.updated", sourceId, item);
        // Outside the runs and after the fork point, so only the boundary keeps it out.
        yield* apply("turn-item.updated", sourceId, {
          ...itemBase(sourceId, "runless", null, 1_500),
          type: "command_execution",
          input: "echo late",
        } as OrchestrationV2TurnItem);
        if (unknownOrdinal !== undefined)
          yield* insertUnknownItem(
            sourceId,
            "unknown",
            RunId.make(`run:${sourceId}:${runOrdinal}`),
            unknownOrdinal,
          );
        yield* apply(
          "thread.created",
          forkId,
          thread(forkId, {
            forkedFrom: {
              type: "run",
              threadId: sourceId,
              runId: RunId.make(`run:${sourceId}:${runOrdinal}`),
            },
          }),
        );
        return yield* store.getThreadSnapshotWindow(forkId, { rowLimit: 50 });
      }).pipe(Effect.provide(layerTest));
    for (const [runOrdinal, ordinal] of [
      // After the last known item of the fork's run.
      [1, 1_900],
      // The only item of the fork's run.
      [2, 2_000],
    ] as const) {
      const expected = yield* inheritedWindow(runOrdinal);
      const actual = yield* inheritedWindow(runOrdinal, ordinal);
      assert.lengthOf(
        expected.projection.visibleTurnItems.filter((row) => row.visibility === "inherited"),
        10,
      );
      assert.deepEqual(actual, expected, `fork of run ${runOrdinal}`);
    }
  }),
);

it.effect("a waiting unknown item does not pull a provider thread into recovery", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const apply = (type: OrchestrationV2DomainEvent["type"], payload: { id: string }) =>
      store.apply(event(type, sourceId, payload.id, payload));
    const providerThreadId = ProviderThreadId.make("provider-thread:unknown-items");
    yield* apply("thread.created", thread(sourceId));
    yield* apply("provider-thread.updated", {
      id: providerThreadId,
      appThreadId: sourceId,
      ownerNodeId: null,
      driver,
      providerInstanceId,
      providerSessionId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: at(1),
      updatedAt: at(1),
    } as { id: string });
    yield* apply("run.created", { ...run(sourceId, 1), providerThreadId } as { id: string });
    yield* insertUnknownItem(
      sourceId,
      "unknown",
      RunId.make(`run:${sourceId}:1`),
      1_000,
      "waiting",
    );
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET provider_thread_id = ${providerThreadId}`;
    assert.deepEqual((yield* store.getRuntimeRecoveryProjection(sourceId)).providerThreads, []);
  }).pipe(Effect.provide(layerTest)),
);

const captureWarnings = () => {
  const warnings: string[] = [];
  const layer = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(Array.isArray(message) ? message[0] : message));
    }),
  ]);
  return { warnings, layer };
};

it.effect(
  "keeps skipped items stored, logs them once, and still fails on broken known items",
  () => {
    const { warnings, layer } = captureWarnings();
    return Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* seed(true);
      const stored = sql`SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
      WHERE type = 'feedback_request' ORDER BY turn_item_id`;
      const before = yield* stored;
      yield* readEverything;
      yield* store.getThreadProjection(sourceId);
      assert.deepEqual(yield* stored, before);
      assert.deepEqual(warnings, [
        "Skipping stored turn items of a type this version does not know",
      ]);

      const itemId = TurnItemId.make(`item:${sourceId}:unknown:${QUEUED}:900`);
      assert.isNull(yield* store.getTurnItem({ threadId: sourceId, itemId }));
      assert.deepEqual(yield* store.getUnreadableThreadIds(), []);
      // A new item still goes after the hidden one, whose place is taken.
      assert.equal(yield* store.getNextTurnItemOrdinal(sourceId), QUEUED * 1_000 + 901);

      // The row's type is known, so neither broken JSON nor a wrong tag inside it is skipped.
      for (const payload of ["not JSON", "{}", encodeJson({ type: "feedback_request" })]) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload}
        WHERE turn_item_id = ${`item:${sourceId}:${RUNS}:reply`}`;
        for (const read of [
          store.getThreadProjection(sourceId).pipe(Effect.asVoid),
          store.getThreadSnapshotWindow(sourceId, { rowLimit: 10 }).pipe(Effect.asVoid),
          store
            .getTurnStartContext(sourceId, RunId.make(`run:${sourceId}:${RUNS}`))
            .pipe(Effect.asVoid),
          store.getTimelinePage(sourceId, { view: "activity", limit: 5_000 }).pipe(Effect.asVoid),
        ])
          assert.equal((yield* Effect.flip(read))._tag, "ProjectionStoreReadError");
        assert.deepEqual(yield* store.getUnreadableThreadIds(), [forkId, sourceId]);
      }
    }).pipe(Effect.provide(Layer.merge(layerTest, layer)));
  },
);

it.effect("a projection replay goes on past an event that carries an unknown item", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const replay = yield* ProjectionReplay.ProjectionReplay;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const [prompt, ...rest] = runItems(sourceId, 1);
    const itemEvent = (item: OrchestrationV2TurnItem) =>
      event("turn-item.updated", sourceId, item.id, item);
    yield* events.append({
      events: [
        event("thread.created", sourceId, sourceId, thread(sourceId)),
        event("run.created", sourceId, "run", run(sourceId, 1)),
        itemEvent(prompt!),
        ...rest.map(itemEvent),
      ],
    });
    const unknown = (position: string) =>
      sql`UPDATE orchestration_events SET payload_json = ${unknownPayload(sourceId, position, null, 7, "completed")}
        WHERE event_id = ${`event:turn-item.updated:item:${sourceId}:${position}`}`;
    yield* unknown("1:command:3");
    yield* unknown("1:command:5");
    const verified = yield* replay.rebuild;
    assert.isTrue(verified.valid);
    assert.lengthOf((yield* store.getThreadProjection(sourceId)).turnItems, 8);
  }).pipe(Effect.provide(layerTest)),
);

const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
  { name: "unknown-turn-items" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      instanceId: providerInstanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("This test stops at the accepted turn"),
    } satisfies ProviderAdapter.ProviderAdapterV2["Service"],
  ]),
  { runEffectWorker: false, databaseLayer: SqlitePersistence.layerMemory },
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect("an item added to a run goes after the run's unknown item, not on its ordinal", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const runId = RunId.make(`run:${sourceId}:1`);
    const write = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
      eventSink.write({
        events: items.map((item) => event("turn-item.updated", sourceId, item.id, item)),
      });
    yield* eventSink.write({
      events: [
        event("thread.created", sourceId, sourceId, thread(sourceId)),
        event("run.created", sourceId, "run", run(sourceId, 1)),
      ],
    });
    const items = runItems(sourceId, 1);
    const reply = items.at(-1)!;
    // Another build stored it before this server first used the run's positions.
    const taken = 1_000_500;
    yield* insertUnknownItem(sourceId, "unknown", runId, taken);
    yield* write(items.slice(0, -1));
    yield* write([reply]);
    const after = yield* orchestrator.getThreadProjection(sourceId);
    assert.equal(
      after.turnItems.find((item) => item.id === reply.id)?.ordinal,
      taken + items.length,
    );
    assert.deepEqual(
      yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${sourceId} GROUP BY ordinal HAVING COUNT(*) > 1`,
      [],
    );
  }).pipe(Effect.provide(layerOrchestrator)),
);

it.effect("a thread with an unknown item continues, replays its commands and forks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const create = {
      type: "thread.create" as const,
      commandId: CommandId.make("unknown-create"),
      threadId: sourceId,
      projectId: ProjectId.make("project:unknown-items"),
      title: "Unknown items",
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    yield* orchestrator.dispatch(create);
    yield* eventSink.write({
      events: [
        event("run.created", sourceId, "run", run(sourceId, 1)),
        ...runItems(sourceId, 1).map((item) => event("turn-item.updated", sourceId, item.id, item)),
      ],
    });
    const runId = RunId.make(`run:${sourceId}:1`);
    yield* insertUnknownItem(sourceId, "unknown", runId, 1_900_000, "waiting");
    // The command that created the thread also left an item event only another build knows.
    // Sequence 0 is free: the running server numbers its own events without reading the table.
    yield* sql`INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id, stream_version,
        event_type, occurred_at, command_id, actor_kind, payload_json, metadata_json,
        application_event_version)
      VALUES (0, 'event:unknown', 'thread', ${sourceId}, 1000, 'turn-item.updated',
        '2026-01-01T00:00:01.000Z', ${create.commandId}, 'server',
        ${unknownPayload(sourceId, "unknown", runId, 1_900_000, "waiting")}, '{}', 2)`;

    const repeated = yield* orchestrator.dispatch(create);
    assert.deepEqual(
      repeated.storedEvents.map((stored) => stored.event.type),
      ["thread.created"],
    );

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("unknown-continue"),
      threadId: sourceId,
      messageId: MessageId.make("unknown-continue"),
      text: "Go on",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const continued = yield* orchestrator.getThreadProjection(sourceId);
    assert.lengthOf(continued.runs, 2);
    const prompt = continued.turnItems.at(-1);
    assert.equal(prompt?.type, "user_message");
    assert.isAbove(prompt?.ordinal ?? 0, 1_900_000);

    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("unknown-fork"),
      sourceThreadId: sourceId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId },
      createdBy: "user",
      creationSource: "web",
    });
    const fork = yield* orchestrator.getThreadProjection(forkId);
    assert.lengthOf(
      fork.visibleTurnItems.filter((row) => row.visibility === "inherited"),
      10,
    );
    assert.equal(
      (yield* orchestrator.getThreadShell(forkId))?.visibleItemCount,
      fork.visibleTurnItems.length,
    );
  }).pipe(Effect.provide(layerOrchestrator)),
);
