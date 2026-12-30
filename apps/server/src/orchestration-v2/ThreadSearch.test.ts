import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ThreadIssueLink,
  type ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  EXACT_PHRASE_GAP,
  foldSearchQuery,
  PHRASE_WORD_ACCENTS,
} from "@t3tools/shared/paletteSearch";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { plainSearchText, readableSearchText, rebuildMessageSearch } from "./messageSearchIndex.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly workflowStepOf?: ThreadId;
    readonly delegatedFrom?: ThreadId;
    readonly movedTo?: ThreadId;
    readonly title?: string;
    readonly settledAt?: DateTime.Utc;
    readonly linkedPullRequest?: ThreadLinkedPullRequest;
    readonly branchPullRequest?: ThreadLinkedPullRequest;
    readonly issues?: ReadonlyArray<ThreadIssueLink>;
    readonly createdBy?: "user" | "agent";
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: overrides.createdBy ?? "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: overrides.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: overrides.linkedPullRequest ?? null,
    branchPullRequest: overrides.branchPullRequest ?? null,
    ...(overrides.issues === undefined ? {} : { issues: overrides.issues }),
    activeProviderThreadId: null,
    lineage: overrides.subagentOf
      ? {
          parentThreadId: overrides.subagentOf,
          relationshipToParent: "subagent",
          rootThreadId: overrides.subagentOf,
        }
      : overrides.sideChatOf
        ? {
            parentThreadId: overrides.sideChatOf,
            relationshipToParent: "fork",
            rootThreadId: overrides.sideChatOf,
            sideChat: true,
          }
        : overrides.workflowStepOf
          ? {
              parentThreadId: overrides.workflowStepOf,
              relationshipToParent: "fork",
              rootThreadId: overrides.workflowStepOf,
              workflowStep: true,
            }
          : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    ...(overrides.delegatedFrom === undefined
      ? {}
      : {
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment:elsewhere"),
            threadId: overrides.delegatedFrom,
            title: "Launcher",
          },
        }),
    ...(overrides.movedTo === undefined
      ? {}
      : {
          handoff: {
            state: "departed" as const,
            handoffId: `handoff:${threadId}`,
            environmentId: EnvironmentId.make("environment:elsewhere"),
            label: "Elsewhere",
            threadId: overrides.movedTo,
          },
        }),
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: overrides.settledAt === undefined ? null : "settled",
    settledAt: overrides.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: {
    readonly minute?: number;
    readonly streaming?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly runId?: RunId;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: options.runId ?? null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: options.streaming ?? false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

// The prefix and suffix are hidden selection context, not text the reader sees.
const quote = serializeAssistantCitation({
  version: 1,
  environmentId: EnvironmentId.make("environment:local"),
  threadId: ThreadId.make("thread:quoted"),
  messageId: MessageId.make("quoted-answer"),
  text: "A lighthouse guides ships safely through the darkness.",
  comment: "what are you talking about",
  start: 0,
  end: 54,
  prefix: "beacon01",
  suffix: "harbor",
});

it.effect.each([true, false])(
  "ThreadSearch excludes bootstrap text before the hit and candidate limits (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:attachments");
      const threadId = ThreadId.make("thread:attachments");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project),
          message(threadId, "ordinary", "user", "Review the attached files in context", {
            minute: 1,
          }),
          message(threadId, "attachment", "user", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, { minute: 2 }),
          message(
            threadId,
            "ultrathink",
            "user",
            `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
            { minute: 3 },
          ),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
      }
      assert.deepEqual((yield* search.search({ query: "conversation context" })).matches, []);
      assert.deepEqual((yield* search.search({ query: "ultrathink" })).matches, []);
      assert.deepEqual(
        (yield* search.search({ query: "attached files" })).matches.map((match) => [
          match.messageId,
          match.snippet,
        ]),
        [[MessageId.make("ordinary"), "Review the attached files in context"]],
      );
      for (const text of [
        ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        `uLtRaThInK:\r\n\t\u00a0${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
      ]) {
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${indexed ? 10_000 : 2000})
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          SELECT 'attachment-limit:' || i, ${threadId}, 'user', 0,
            ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', ${text})
          FROM n
        `;
        assert.deepEqual(
          (yield* search.search({ query: "context" })).matches.map((match) => match.messageId),
          [MessageId.make("ordinary")],
        );
        yield* sql`
          DELETE FROM orchestration_v2_projection_messages WHERE message_id LIKE 'attachment-limit:%'
        `;
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ThreadSearch excludes legacy placeholders still in the index", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:legacy-attachments");
    const threadId = ThreadId.make("thread:legacy-attachments");
    yield* createProject(project);
    // Simulate the pre-upgrade trigger, which indexed attachment placeholders.
    yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
    yield* sql`
      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        VALUES (new.rowid, json_extract(new.payload_json, '$.text'));
      END
    `;
    yield* Effect.forEach(
      [
        thread(threadId, project),
        message(threadId, "ordinary", "user", "Review the attached files in context"),
        message(threadId, "attachment", "user", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT),
        message(
          threadId,
          "ultrathink",
          "user",
          `uLtRaThInK:\r\n\t\u00a0${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        ),
      ],
      projections.apply,
      { discard: true },
    );
    assert.lengthOf(
      yield* sql`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH '"context"'`,
      3,
    );
    assert.deepEqual((yield* search.search({ query: "conversation context" })).matches, []);
    assert.deepEqual((yield* search.search({ query: "ultrathink" })).matches, []);
    assert.deepEqual(
      (yield* search.search({ query: "context" })).matches.map((match) => match.messageId),
      [MessageId.make("ordinary")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("reads the newest hits without sorting all of them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [match, cjkMatch] of [
        ['"needle"', null],
        [null, '"部署"'],
        [null, null],
      ] as const) {
        const plan = yield* sql<{
          readonly detail: string;
        }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, cjkMatch, substrings: "[]", shortSpellings: "[]", beforeRowid: null, hitLimit: 2000, projectIds: null, excludedThreadIds: "[]", refreshThrough: 0 })}`;
        assert.isFalse(
          plan.some((row) => row.detail.includes("TEMP B-TREE")),
          plan.map((row) => row.detail).join("\n"),
        );
        if (match !== null || cjkMatch !== null) {
          // Once for the hits, once for the threads of a search with few hits.
          assert.lengthOf(
            plan.filter((row) =>
              row.detail.startsWith("SEARCH messages USING INTEGER PRIMARY KEY"),
            ),
            2,
            plan.map((row) => row.detail).join("\n"),
          );
        }
        // A cancelled run can hold tens of thousands of items; scanning them per hit took 50 s.
        assert.isTrue(
          plan.some(
            (row) =>
              row.detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx") &&
              row.detail.includes("<expr>=?"),
          ),
          plan.map((row) => row.detail).join("\n"),
        );
      }
    }),
  );

  it.effect("reads only the scoped projects' threads through the project index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [match, cjkMatch] of [
        ['"needle"', null],
        [null, '"部署"'],
      ] as const) {
        const plan = yield* sql<{
          readonly detail: string;
        }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, cjkMatch, substrings: "[]", shortSpellings: "[]", beforeRowid: null, hitLimit: 2000, projectIds: '["project"]', excludedThreadIds: "[]", refreshThrough: 0 })}`;
        const details = plan.map((row) => row.detail);
        assert.isTrue(
          details.some((detail) =>
            detail.includes("orchestration_v2_projection_threads_project_updated_idx"),
          ),
          details.join("\n"),
        );
        // The few-hit branch must seek by thread ID even with a project filter.
        assert.isTrue(
          details.some(
            (detail) => detail.startsWith("SEARCH threads ") && detail.includes("thread_id=?"),
          ),
          details.join("\n"),
        );
        assert.isFalse(
          details.some((detail) => detail.includes("TEMP B-TREE")),
          details.join("\n"),
        );
        // Hits outside the scope must leave before the run and item lookups, not after.
        const eligibleLookup = details.findIndex((detail) => detail.startsWith("SEARCH eligible"));
        assert.isAtLeast(eligibleLookup, 0, details.join("\n"));
        assert.isBelow(
          eligibleLookup,
          details.findIndex((detail) => detail.startsWith("SEARCH runs")),
          details.join("\n"),
        );
      }
    }),
  );

  it.effect("reads unscoped eligible threads through the active shell index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match: '"needle"', cjkMatch: null, substrings: "[]", shortSpellings: "[]", beforeRowid: null, hitLimit: 2000, projectIds: null, excludedThreadIds: "[]", refreshThrough: 0 })}`;
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_active_shell_idx"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );

      // Older settled title search must reject rows on indexed settled and lineage columns
      // before SQLite reads the table row and parses payload_json.
      const olderSettled = yield* sql<{
        readonly opcode: string;
        readonly p1: number;
        readonly p3: number;
        readonly p4: string | null;
      }>`EXPLAIN ${ThreadSearch.olderSettledTitleCandidatesQuery(sql, { before: "2026-06-01T00:00:00.000Z", projectIds: null })}`;
      const seekIndex = olderSettled.findIndex((row) => row.opcode === "DeferredSeek");
      assert.isAtLeast(seekIndex, 0);
      const seek = olderSettled[seekIndex]!;
      const tableReadIndex = olderSettled.findIndex(
        (row, index) => index > seekIndex && row.opcode === "Column" && row.p1 === seek.p3,
      );
      const indexReadsBeforeTable = olderSettled
        .slice(seekIndex + 1, tableReadIndex)
        .filter((row) => row.opcode === "Column" && row.p1 === seek.p1);
      assert.isAtLeast(indexReadsBeforeTable.length, 4);
      // The scored fields come from one multi-path extract, not one parse of payload_json each.
      const payloadExtracts = olderSettled.filter(
        (row) => row.opcode.includes("Function") && row.p4?.startsWith("json_extract("),
      );
      assert.isAtMost(payloadExtracts.length, 3);
    }),
  );

  it.effect("returns one finished user or assistant match per active thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(ThreadId.make("thread:archived"), project, { archivedAt: at(1) }),
        message(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches
          .map((match) => [match.threadId, match.source, match.snippet, match.messageId])
          .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          [assistantOnly, "assistant", "needle in an answer", "assistant-only"],
          [both, "user", "newer needle question", "both-user-new"],
        ],
      );
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);
    }),
  );

  it.effect("matches the readable text of quotes and their comments", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation");
      const threadId = ThreadId.make("thread:citation");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project),
          message(threadId, "citation", "user", `${quote} quiet silver lantern`),
        ],
        projections.apply,
        { discard: true },
      );
      const snippets = (query: string) =>
        Effect.map(search.search({ query }), (result) =>
          result.matches
            .filter((match) => match.threadId === threadId)
            .map((match) => match.snippet),
        );

      const readable =
        "A lighthouse guides ships safely through the darkness. Comment: what are you talking about quiet silver lantern";
      assert.deepEqual(yield* snippets("what are you talking about"), [
        `…${readable.slice(readable.indexOf("the darkness"))}`,
      ]);
      assert.deepEqual(yield* snippets("ships safely through"), [readable]);
      assert.deepEqual(yield* snippets("beacon01"), []);
      assert.deepEqual(yield* snippets("harbor"), []);

      yield* projections.apply(message(threadId, "citation", "user", "quiet silver lantern"));
      assert.deepEqual(yield* snippets("what are you talking about"), []);
      assert.deepEqual(yield* snippets("lantern"), ["quiet silver lantern"]);
    }),
  );

  it.effect("finds accented, CJK, and apostrophe words of a quote through the index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation-index");
      const threadId = ThreadId.make("thread:citation-index");
      // The stored link percent-encodes these words; the index must hold them as they read.
      const encodedQuote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:quoted"),
        messageId: MessageId.make("quoted-answer"),
        text: "The kittiwake's résumé mentions 灯台の光 twice.",
        comment: "naïve question в логах",
        start: 0,
        end: 44,
        prefix: "",
        suffix: "",
      });
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "citation-index", "user", encodedQuote)],
        projections.apply,
        { discard: true },
      );
      const index = yield* sql`
        SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
      `;
      assert.lengthOf(index, 1);
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      for (const query of [
        "kittiwake's",
        "kittiwake’s",
        "résumé",
        "灯台の光",
        "naïve",
        "логах в",
      ]) {
        assert.deepEqual(yield* threadIds(query), [threadId], query);
      }
      // `t3 doctor` rebuilds the index after VACUUM; quotes must still read.
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* threadIds("résumé"), [threadId]);

      yield* projections.apply(message(threadId, "citation-index", "user", "plain words"));
      assert.deepEqual(yield* threadIds("résumé"), []);
      assert.deepEqual(yield* threadIds("plain"), [threadId]);
    }),
  );

  it.effect("indexes a message when it finishes streaming and follows later edits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-sync");
      const threadId = ThreadId.make("thread:sync");
      yield* createProject(project);
      yield* projections.apply(thread(threadId, project));
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      yield* projections.apply(
        message(threadId, "sync", "assistant", "streaming draft", { streaming: true }),
      );
      assert.deepEqual(yield* threadIds("draft"), []);

      yield* projections.apply(message(threadId, "sync", "assistant", "finished answer"));
      assert.deepEqual(yield* threadIds("finished"), [threadId]);

      yield* projections.apply(message(threadId, "sync", "assistant", "edited reply"));
      assert.deepEqual(yield* threadIds("finished"), []);
      assert.deepEqual(yield* threadIds("edited"), [threadId]);
    }),
  );

  it.effect("matches inside identifiers and skips hidden threads and short tokens", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-tokens");
      const parent = ThreadId.make("thread:tokens-parent");
      const subagent = ThreadId.make("thread:tokens-subagent");
      const sideChat = ThreadId.make("thread:tokens-side-chat");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "parent", "user", "Rename ThreadSearchService before shipping"),
          message(
            parent,
            "webhook",
            "assistant",
            "Run it with https://relay.test/v1/hooks/0123456789abcdef/scheduled-task:7f3a9c1e/whk_secretvalue",
          ),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "subagent", "assistant", "ThreadSearchService renamed"),
          thread(sideChat, project, { sideChatOf: parent, title: "ThreadSearchService question" }),
          message(sideChat, "side-chat", "user", "Why rename ThreadSearchService?"),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "search servi" });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.snippet]),
        [[parent, "Rename ThreadSearchService before shipping"]],
      );
      // A snippet cut inside a webhook URL shows its token as withheld, and the token is not searchable.
      assert.deepEqual(
        (yield* search.search({ query: "7f3a9c1e" })).matches.map((match) => match.snippet),
        ["…89abcdef/scheduled-task:7f3a9c1e/[withheld]"],
      );
      assert.deepEqual((yield* search.search({ query: "whk_secretvalue" })).matches, []);
      // "ab" alone cannot use the index; with a longer token it narrows the hits.
      assert.deepEqual((yield* search.search({ query: "ab" })).matches, []);
      assert.lengthOf((yield* search.search({ query: "renam be" })).matches, 1);
      assert.lengthOf((yield* search.search({ query: "renam ab" })).matches, 0);
    }),
  );

  it.effect("leaves out delegated and moved threads and workflow steps, title and messages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-scope");
      const id = (name: string) => ThreadId.make(`thread:scope-${name}`);
      const text = "wolverine の部署 と 𠮷野 と 〆切";
      const threads = [
        ["listed", {}],
        ["fork", {}],
        ["subagent", { subagentOf: id("listed") }],
        ["side-chat", { sideChatOf: id("listed") }],
        ["step", { workflowStepOf: id("listed") }],
        ["delegated", { delegatedFrom: ThreadId.make("thread:launcher") }],
        ["moved", { movedTo: ThreadId.make("thread:continued") }],
      ] as const;
      yield* createProject(project);
      yield* Effect.forEach(
        threads.flatMap(([name, overrides]) => [
          thread(id(name), project, { title: `wolverine ${name}`, settledAt: at(1), ...overrides }),
          message(id(name), `scope-${name}`, "user", text),
        ]),
        projections.apply,
        { discard: true },
      );
      const listed = [id("fork"), id("listed")];
      const messages = (query: string) =>
        Effect.map(search.search({ query, projectIds: [project] }), ({ matches }) =>
          matches.map((match) => match.threadId).toSorted(),
        );
      const indexed = (index: string) =>
        Effect.map(
          sql<{ readonly threadId: ThreadId }>`
            SELECT messages.thread_id AS "threadId"
            FROM ${sql.literal(index)} AS search
            INNER JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = search.rowid
            WHERE messages.message_id LIKE 'scope-%'
            ORDER BY messages.thread_id
          `,
          (rows) => rows.map((row) => row.threadId),
        );
      const indexes = ["orchestration_v2_message_search", "orchestration_v2_message_cjk_search"];
      const queries = ["wolverine", "部署", "𠮷野", "〆切", "の部署"];
      const assertListed = (expected: ReadonlyArray<ThreadId>, stage: string) =>
        Effect.gen(function* () {
          for (const query of queries) {
            assert.deepEqual(yield* messages(query), expected, `${stage}: ${query}`);
          }
          for (const index of indexes) assert.deepEqual(yield* indexed(index), expected, index);
          const older = yield* search.searchOlderSettled({
            query: "wolverine",
            before: DateTime.formatIso(at(30)),
            projectIds: [project],
            messageThreadIds: threads.map(([name]) => id(name)),
          });
          assert.deepEqual(older.toSorted(), expected, stage);
          const ranked = yield* search.searchThreads({ query: "wolverine", projectId: project });
          assert.deepEqual(
            ranked.matches.map((match) => match.threadId).toSorted(),
            expected,
            stage,
          );
        });
      yield* assertListed(listed, "created");

      // A move to another environment takes the thread out, and one that comes back is found again.
      const setHandoff = (state: string) => sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.handoff.state', ${state})
        WHERE thread_id = ${id("fork")}
      `;
      yield* setHandoff("departing");
      yield* assertListed(listed, "departing");
      yield* setHandoff("departed");
      yield* assertListed([id("listed")], "departed");
      yield* setHandoff("failed");
      yield* assertListed(listed, "back");

      yield* rebuildMessageSearch(sql);
      yield* assertListed(listed, "rebuilt");
    }),
  );

  it.effect("indexes neither subagent messages nor rewrites that keep the text", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:search-index-writes");
      const parent = ThreadId.make("thread:index-parent");
      const subagent = ThreadId.make("thread:index-subagent");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "index-parent", "assistant", "parent answer"),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "index-subagent", "assistant", "subagent answer"),
        ],
        projections.apply,
        { discard: true },
      );
      const indexedThreads = sql<{ readonly threadId: string }>`
        SELECT messages.thread_id AS "threadId"
        FROM orchestration_v2_message_search AS search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = search.rowid
        WHERE messages.thread_id IN (${parent}, ${subagent})
      `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
      assert.deepEqual(yield* indexedThreads, [parent]);

      // total_changes counts trigger writes, so 1 means the index was untouched.
      const changes = sql<{ readonly n: number }>`SELECT total_changes() AS n`.pipe(
        Effect.map(([row]) => row?.n ?? 0),
      );
      const before = yield* changes;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.updatedAt', '2026-09-27T01:00:00.000Z')
        WHERE message_id = 'index-parent'
      `;
      assert.strictEqual((yield* changes) - before, 1);
      assert.deepEqual(yield* indexedThreads, [parent]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch filters before it ranks", (it) => {
  it.effect("orders message matches by when they were written, not by row order", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:written");
      yield* createProject(project);
      const recent = ThreadId.make("thread:written-recent");
      const imported = ThreadId.make("thread:written-imported");
      // An imported history lands after newer messages in row order.
      yield* Effect.forEach(
        [
          thread(recent, project),
          message(recent, "written-recent", "user", "kestrel deploy notes", { minute: 30 }),
          thread(imported, project),
          message(imported, "written-imported", "user", "kestrel deploy notes", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "kestrel" });
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [recent, imported],
      );
    }),
  );

  it.effect("ranks a thread about the word above a passing mention", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:about");
      yield* createProject(project);
      const about = ThreadId.make("thread:about-osprey");
      const mention = ThreadId.make("thread:mention-osprey");
      yield* Effect.forEach(
        [
          thread(about, project),
          ...Array.from({ length: 12 }, (_, index) =>
            message(about, `about-osprey-${index}`, "assistant", `osprey step ${index}`, {
              minute: 2,
            }),
          ),
          thread(mention, project),
          message(mention, "mention-osprey", "user", "also check osprey", { minute: 5 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "osprey" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [about, 12],
          [mention, 1],
        ],
      );
    }),
  );

  it.effect("counts a thread's hits at its best match only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:best-hits");
      yield* createProject(project);
      const clarks = ThreadId.make("thread:clarks");
      const larks = ThreadId.make("thread:lark-many");
      yield* Effect.forEach(
        [
          thread(clarks, project),
          message(clarks, "clarks-lark", "user", "Lark once", { minute: 3 }),
          ...Array.from({ length: 31 }, (_, index) =>
            message(clarks, `clarks-${index}`, "assistant", "Clark the plan", { minute: 3 }),
          ),
          thread(larks, project),
          ...Array.from({ length: 8 }, (_, index) =>
            message(larks, `lark-many-${index}`, "assistant", "Lark again", { minute: 3 }),
          ),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "lark" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [larks, 8],
          [clarks, 1],
        ],
      );
    }),
  );

  it.effect("finds a visible match behind hundreds of hidden or narrower hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:crowded");
      const parent = ThreadId.make("thread:crowded-parent");
      const subagent = ThreadId.make("thread:crowded-subagent");
      const older = ThreadId.make("thread:crowded-older");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          thread(subagent, project, { subagentOf: parent }),
          thread(older, project),
          ...Array.from({ length: 450 }, (_, index) =>
            message(subagent, `subagent-${index}`, "assistant", "needle needle"),
          ),
          ...Array.from({ length: 450 }, (_, index) =>
            message(older, `older-${index}`, "assistant", "pnpm 11 pnpm"),
          ),
          message(parent, "parent-needle", "user", "a needle in a long haystack of other words"),
          // Agent-written notices in user messages are not indexed, so they never read as "You".
          message(older, "older-notice", "user", "needle update from a watched pull request", {
            createdBy: "agent",
          }),
          message(parent, "parent-pnpm", "user", "moved the repo to pnpm 12 today"),
        ],
        projections.apply,
        { discard: true },
      );

      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("needle"), [parent]);
      assert.deepEqual(yield* threadIds("pnpm 12"), [parent]);
    }),
  );

  it.effect("finds a query in double quotes only where its words are together", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:exact");
      const together = ThreadId.make("thread:exact-together");
      const wrapped = ThreadId.make("thread:exact-wrapped");
      const apart = ThreadId.make("thread:exact-apart");
      const apartText = `missing notes. ${"Other words. ".repeat(8)}The osprey files`;
      // Wrapped as far apart as the matcher accepts, with marks the index keeps: it must
      // still read it.
      const wrappedText = ["still missing", "osprey", "files"].join(
        `${"\u0338".repeat(PHRASE_WORD_ACCENTS)}\n${" ".repeat(EXACT_PHRASE_GAP - 1)}`,
      );
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(together, project),
          message(together, "exact-together", "user", "the Missing osprey files turned up"),
          message(together, "exact-short-word", "user", "an osprey is back"),
          thread(wrapped, project),
          message(wrapped, "exact-wrapped", "assistant", wrappedText),
          thread(apart, project),
          message(apart, "exact-apart", "user", apartText),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.sameMembers(yield* threadIds("missing osprey files"), [together, wrapped, apart]);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
      // Newer messages with the words apart, or close but not together, do not hide the phrase:
      // the first would fill the candidates the index reads, the second the hits it returns.
      const addNewer = (id: string, text: string, count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT ${id} || i, ${apart}, 'user', 0,
          ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', ${text})
        FROM n
      `;
      yield* addNewer("exact-close:", "missing the osprey files", 2000);
      // Nor when the index can read only one of the phrase's words.
      assert.sameMembers(yield* threadIds('"osprey is"'), [together]);
      yield* addNewer("exact-apart:", apartText, 10_000);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
    }),
  );

  it.effect("keeps a thread picked for the query when the limit cuts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const busy = ThreadId.make("thread:plover-busy");
      const picked = ThreadId.make("thread:plover-picked");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(busy, project),
          message(busy, "plover-1", "user", "plover notes", { minute: 3 }),
          message(busy, "plover-2", "user", "more plover notes", { minute: 4 }),
          thread(picked, project),
          message(picked, "plover-old", "user", "one plover mention", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = () =>
        search
          .search({ query: "plover", limit: 1 })
          .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds(), [busy]);
      // A pick at time 0 would read as no pick.
      yield* TestClock.adjust("1 day");
      const at = DateTime.toEpochMillis(yield* DateTime.now);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.opens', json(${JSON.stringify({
          openedAt: at,
          score: 1,
          picks: [{ query: "plover", at }],
        })}))
        WHERE thread_id = ${picked}
      `;
      assert.deepEqual(yield* threadIds(), [picked]);
    }),
  );

  it.effect("leaves out answers in their question card and turns the thread hides", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:answers");
      const asked = ThreadId.make("thread:answers");
      const rewound = ThreadId.make("thread:rewound");
      const queued = ThreadId.make("thread:queued");
      const stopped = ThreadId.make("thread:stopped");
      const recovered = ThreadId.make("thread:recovered");
      const restarted = ThreadId.make("thread:restarted");
      const run = (owner: ThreadId, status: "rolled_back" | "cancelled", started = true) =>
        ({
          id: EventId.make(`run:${owner}`),
          type: "run.created",
          threadId: owner,
          runId: RunId.make(`run:${owner}`),
          nodeId: NodeId.make(`node:${owner}`),
          providerInstanceId,
          occurredAt: at(2),
          payload: {
            id: RunId.make(`run:${owner}`),
            threadId: owner,
            ordinal: 1,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make(`${owner}:prompt`),
            rootNodeId: NodeId.make(`node:${owner}`),
            activeAttemptId: null,
            status,
            requestedAt: at(1),
            startedAt: started ? at(1) : null,
            completedAt: at(2),
            checkpointId: null,
            contextHandoffId: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const shown = (owner: ThreadId, id: string, as: "turn_start" | "queued_turn" | "reply") =>
        ({
          id: EventId.make(`item:${id}`),
          type: "turn-item.updated",
          threadId: owner,
          occurredAt: at(2),
          payload: {
            id: TurnItemId.make(id),
            threadId: owner,
            runId: RunId.make(`run:${owner}`),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: at(1),
            completedAt: at(1),
            updatedAt: at(1),
            messageId: MessageId.make(id),
            text: "",
            ...(as === "reply"
              ? { type: "assistant_message", streaming: false }
              : {
                  type: "user_message",
                  inputIntent: as,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                }),
          },
        }) satisfies OrchestrationV2DomainEvent;
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(asked, project),
          message(asked, "async-answer:request-1", "user", "use the albatross drive"),
          thread(rewound, project),
          run(rewound, "rolled_back"),
          message(rewound, "rewound-reply", "assistant", "the albatross drive is ready", {
            runId: RunId.make(`run:${rewound}`),
          }),
          thread(queued, project),
          run(queued, "cancelled", false),
          message(queued, "queued-prompt", "user", "then mount the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          // A queued prompt usually has no item; an edited one has a queued item.
          message(queued, "requeued-prompt", "user", "then eject the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          shown(queued, "requeued-prompt", "queued_turn"),
          // A stopped turn keeps its prompt and whatever the agent already said.
          thread(stopped, project),
          run(stopped, "cancelled"),
          message(stopped, "stopped-prompt", "user", "format the albatross drive", {
            runId: RunId.make(`run:${stopped}`),
          }),
          shown(stopped, "stopped-prompt", "turn_start"),
          thread(recovered, project),
          run(recovered, "cancelled"),
          message(recovered, "recovered-reply", "assistant", "the albatross drive is formatted", {
            runId: RunId.make(`run:${recovered}`),
          }),
          shown(recovered, "recovered-reply", "reply"),
          // A restart cancels a turn that already took its queued prompt.
          thread(restarted, project),
          run(restarted, "cancelled"),
          message(restarted, "delivered-prompt", "user", "then label the albatross drive", {
            runId: RunId.make(`run:${restarted}`),
          }),
          shown(restarted, "delivered-prompt", "queued_turn"),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        (yield* search.search({ query: "albatross" })).matches
          .map((match) => match.messageId)
          .sort(),
        [
          MessageId.make("delivered-prompt"),
          MessageId.make("recovered-reply"),
          MessageId.make("stopped-prompt"),
        ],
      );
    }),
  );

  it.effect("matches messages as they read, with links as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      const labeled = ThreadId.make("thread:heron-label");
      const addressOnly = ThreadId.make("thread:heron-address");
      const mention = ThreadId.make("thread:heron-mention");
      const escaped = ThreadId.make("thread:heron-escaped");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(labeled, project),
          message(labeled, "heron-label", "assistant", "See [the heron plan](https://x.dev/a) now"),
          message(labeled, "heron-cjk", "user", "次は[通知画面](https://x.dev/y)の確認をします"),
          thread(addressOnly, project),
          message(addressOnly, "heron-address", "user", "Read [this](https://heron.dev/b)"),
          thread(mention, project),
          message(
            mention,
            "heron-mention",
            "user",
            String.raw`Fix [\_\_init\_\_.py](pkg/__init__.py), [\_café\_.py](pkg/_caf%C3%A9_.py), [\~\~draft\~\~.md](./notes/~~draft~~.md), [&#91;TODO&#93;.md](notes/%5BTODO%5D.md), and [\&#91;lit\&#93;.md](./notes/%26%2391;lit%26%2393;.md)`,
          ),
          thread(escaped, project),
          message(
            escaped,
            "heron-citations",
            "assistant",
            String.raw`Updated [posts.\$postId.tsx](<src/routes/posts.$postId.tsx#L12>) and [\[\[...slug\]\].tsx](<src/pages/[[...slug]].tsx#L1>)`,
          ),
          message(
            escaped,
            "heron-controls",
            "user",
            String.raw`See \[kept](https://esc.dev/x), [v1\.2 \#3](https://release.dev/n) and [\[fix\](retention)](t3-thread://v1/t2)`,
          ),
          message(
            escaped,
            "heron-badge",
            "user",
            String.raw`Open [![\_badge\_](https://img.example/badge-artwork.png)](https://docs.example/releases) now`,
          ),
          message(
            escaped,
            "heron-code",
            "user",
            "Open [\\_caption\\_ `[sample](literalneedle)` now](https://example.test/outerneedle).",
          ),
          message(
            escaped,
            "heron-code-cr",
            "user",
            "See [\\_first\\_ `one](https://example.test/firsthidden).\r\rSee [\\_secondparagraph\\_ `two](https://example.test/secondhidden).",
          ),
          message(
            escaped,
            "heron-nested-tails",
            "user",
            String.raw`Inspect [\_\_nested\_\_.py](https://example.test/Foo_(bar_(baz))) and [quoted-plan](https://example.test/double-hidden "say \"v2\"") now`,
          ),
          message(escaped, "heron-multiline-tail", "user", "Keep [c](https://x.dev/multi-kept\n)"),
          message(
            escaped,
            "heron-prose",
            "assistant",
            "Edit \\_\\_prose\\_\\_.py and foo\\_bar\\_baz from C:\\Users\\me\\.t3\\shot.png per \\d+\\.\\d+ or `raw\\_span`\n\n```\nfenced\\_kept\n```",
          ),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "heron" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.snippet]),
        [[labeled, "See the heron plan now"]],
      );
      assert.deepEqual(
        (yield* search.search({ query: "通知画面の確認" })).matches.map((match) => match.threadId),
        [labeled],
      );
      for (const query of [
        "__init__.py",
        "_café_.py",
        "~~draft~~.md",
        "[TODO",
        "[TODO].md",
        "&#91;lit&#93;.md",
      ]) {
        const mentions = yield* search.search({ query });
        assert.deepEqual(
          mentions.matches.map((match) => [match.threadId, match.snippet.includes(query)]),
          [[mention, true]],
        );
      }
      assert.deepEqual((yield* search.search({ query: "[lit" })).matches, []);
      for (const [query, expectedSnippetPart] of [
        ["posts.$postId.tsx", "posts.$postId.tsx"],
        ["[[...slug]].tsx", "[[...slug]].tsx"],
        ["esc.dev", "[kept](https://esc.dev/x)"],
        ["retention", "[fix](retention)"],
        ["v1.2 #3", "v1.2 #3"],
        ["_badge_", "Open _badge_ now"],
        ["_caption_", "_caption_"],
        ["literalneedle", "[sample](literalneedle)"],
        ["_secondparagraph_", "_secondparagraph_"],
        ["__nested__.py", "Inspect __nested__.py and quoted-plan now"],
        ["multi-kept", "[c](https://x.dev/multi-kept )"],
        [
          "__prose__.py",
          String.raw`Edit __prose__.py and foo_bar_baz from C:\Users\me\.t3\shot.png per \d+.\d+`,
        ],
        [String.raw`raw\_span`, String.raw`raw\_span fenced\_kept`],
        [String.raw`fenced\_kept`, String.raw`fenced\_kept`],
      ] as const) {
        const hits = (yield* search.search({ query })).matches;
        assert.deepEqual(
          hits.map((match) => match.threadId),
          [escaped],
          query,
        );
        assert.isTrue(
          hits[0]!.snippet.includes(expectedSnippetPart),
          `${query}: expected ${hits[0]!.snippet} to include ${expectedSnippetPart}`,
        );
      }
      for (const hidden of [
        "src/pages",
        "src/routes",
        "t3-thread",
        "release.dev",
        "badge-artwork",
        "docs.example",
        "outerneedle",
        "firsthidden",
        "secondhidden",
        "bar_(baz)",
        "double-hidden",
        "fenced_kept",
      ]) {
        assert.deepEqual((yield* search.search({ query: hidden })).matches, [], hidden);
      }
    }),
  );

  it.effect("reads at most the newest 10,000 index hits, however many the filters drop", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:kestrel");
      const old = ThreadId.make("thread:kestrel-old");
      const busy = ThreadId.make("thread:kestrel-busy");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(old, project),
          message(old, "kestrel-old", "user", "kestrel ci is red"),
          thread(busy, project),
        ],
        projections.apply,
        { discard: true },
      );
      const insertBusy = (count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'kestrel-busy-' || i, ${busy}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'kestrel packages')
        FROM n
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      yield* insertBusy(9_999);
      assert.deepEqual(yield* threadIds("kestrel ci"), [old]);
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${busy}`;
      yield* insertBusy(10_000);
      assert.deepEqual(yield* threadIds("kestrel ci"), []);
    }),
  );
});

it.effect.each([true, false])(
  "ThreadSearch narrows Cyrillic and accent-folded Latin short words before the hit limit (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:short-limit");
      const older = ThreadId.make("thread:short-older");
      const olderFrench = ThreadId.make("thread:short-older-french");
      const newer = ThreadId.make("thread:short-newer");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(older, project),
          message(older, "older", "user", "В логах ошибка"),
          thread(olderFrench, project),
          message(olderFrench, "older-french", "user", "École fermée à Lyon"),
          thread(newer, project),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
      }
      // More newer hits for the long word than one read holds, none with the short one.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'short-newer-' || i || '-' || word, ${newer}, 'assistant', 0,
          ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', text)
        FROM n, (SELECT 'ru' AS word, 'ошибка здесь' AS text UNION ALL SELECT 'fr', 'fermée ici')
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("ошибка в"), [older]);
      assert.deepEqual(yield* threadIds("fermée ec"), [olderFrench]);
    }).pipe(Effect.provide(layerTest)),
);

// A two-character CJK word reads the pair index instead of the trigram one; without both it scans.
it.effect.each([true, false])(
  "ThreadSearch finds a curly apostrophe for a straight one and back (indexed: %s)",
  (indexed) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:apostrophes");
      const curly = ThreadId.make("thread:apostrophe-curly");
      const straight = ThreadId.make("thread:apostrophe-straight");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(curly, project),
          message(curly, "apostrophe-curly", "user", "部署 the gannet\u2019s nest"),
          thread(straight, project),
          message(straight, "apostrophe-straight", "user", "部署 a kittiwake's nest"),
        ],
        projections.apply,
        { discard: true },
      );
      if (!indexed) {
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_update`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* sql`DROP TABLE orchestration_v2_message_cjk_search`;
      }
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      for (const query of ["gannet's", "部署 gannet's"]) {
        assert.deepEqual(yield* threadIds(query), [curly], query);
      }
      for (const query of ["kittiwake\u2019s", "部署 kittiwake\u2019s"]) {
        assert.deepEqual(yield* threadIds(query), [straight], query);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ThreadSearch short words outside ASCII", (it) => {
  it.effect("finds them in any case or accent, with or without the index", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:short-non-ascii");
      const russian = ThreadId.make("thread:short-russian");
      const french = ThreadId.make("thread:short-french");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(russian, project),
          message(russian, "russian", "user", "В логах ошибка"),
          thread(french, project),
          message(french, "french", "user", "École fermée à Lyon"),
          message(french, "french-shout", "user", "Météo école"),
          message(french, "romanian", "user", "Școala închisă"),
          message(french, "vietnamese", "user", "Hồ Chí Minh"),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      const assertMatches = Effect.gen(function* () {
        assert.deepEqual(yield* threadIds("ошибка в"), [russian]);
        assert.deepEqual(yield* threadIds("fermée éc"), [french]);
        assert.deepEqual(yield* threadIds("ecole fermée"), [french]);
        assert.deepEqual(yield* threadIds("école me"), [french]);
        assert.deepEqual(yield* threadIds("închisă sc"), [french]);
        assert.deepEqual(yield* threadIds("chí ho"), [french]);
        // They still narrow: a word the message lacks rules it out.
        assert.deepEqual(yield* threadIds("ошибка я"), []);
        assert.deepEqual(yield* threadIds("fermée ce"), []);
      });
      yield* assertMatches;
      yield* sql`DROP TABLE orchestration_v2_message_search`;
      yield* assertMatches;
    }),
  );
});

it.layer(layerTest)("ThreadSearch across scripts and without the index", (it) => {
  it.effect(
    "matches Korean, Japanese, and two-character Chinese words, and whole short words",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:scripts");
        const threadId = ThreadId.make("thread:scripts");
        const drafts = ThreadId.make("thread:drafts");
        const addresses = ThreadId.make("thread:addresses");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(threadId, project),
            message(threadId, "korean", "user", "검색 기능을 고쳐 주세요"),
            message(threadId, "japanese", "user", "がんばって検索します"),
            message(threadId, "chinese", "user", "明天部署到生产环境"),
            message(threadId, "fts", "assistant", "the FTS index is ready"),
            thread(drafts, project),
            message(drafts, "drafts", "assistant", "saved two drafts and shifts"),
            message(threadId, "camel", "assistant", "Configure enableFTS today"),
            message(threadId, "accented", "user", "Review Résumé indexing"),
            thread(addresses, project),
            message(addresses, "addresses", "user", "This addresses Résumé indexing"),
          ],
          projections.apply,
          { discard: true },
        );
        const threadIds = (query: string) =>
          search
            .search({ query })
            .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

        // Short words must start a word, which camelCase and accented words do.
        for (const query of ["검색 기능", "がんばって", "部署", "fts", "enable"]) {
          assert.deepEqual(yield* threadIds(query), [threadId], query);
        }
        // "res" inside "addresses" does not hide the accented word after it.
        assert.sameMembers(yield* threadIds("res"), [threadId, addresses]);
        // Beside a two-character CJK word, an accented word still finds its plain spelling.
        const resume = ThreadId.make("thread:resume");
        const decomposed = ThreadId.make("thread:decomposed");
        yield* Effect.forEach(
          [
            thread(resume, project),
            message(resume, "resume", "user", "Review resume 部署"),
            thread(decomposed, project),
            message(decomposed, "decomposed", "user", "Review re\u0301sume\u0301 部署"),
          ],
          projections.apply,
          { discard: true },
        );
        for (const query of ["résumé 部署", "resume 部署", "résumé"]) {
          assert.include(yield* threadIds(query), resume, query);
        }
        // The scan strips separate accents as the index does.
        assert.include(yield* threadIds("resume 部署"), decomposed);
        // Beside a CJK word, other words fold as the scan folds them, strokes included.
        const strokes = ThreadId.make("thread:strokes");
        yield* Effect.forEach(
          [thread(strokes, project), message(strokes, "strokes", "user", "Łódź điện 部署")],
          projections.apply,
          { discard: true },
        );
        for (const query of ["lodz 部署", "dien 部署"]) {
          assert.deepEqual(yield* threadIds(query), [strokes], query);
        }
        // A short word's plain letter still finds that letter written as an accented capital.
        const capitals = ThreadId.make("thread:capitals");
        yield* Effect.forEach(
          [thread(capitals, project), message(capitals, "capitals", "user", "Review résumé ÇÀ")],
          projections.apply,
          { discard: true },
        );
        assert.include(yield* threadIds("résumé ça"), capitals);
        // A short accented or stroke word finds its plain spelling and sibling accents.
        const latin = ThreadId.make("thread:latin");
        yield* Effect.forEach(
          [
            thread(latin, project),
            message(latin, "latin", "user", "Kestrel lo nè"),
            message(latin, "ascii-latin", "user", "Falcon LO ne"),
          ],
          projections.apply,
          { discard: true },
        );
        for (const query of ["kestrel ło", "kestrel né", "falcon ło", "falcon né"]) {
          assert.include(yield* threadIds(query), latin, query);
        }
        // A word beats the same letters inside a longer word, even in an older message.
        const trust = ThreadId.make("thread:trust");
        const rust = ThreadId.make("thread:rust");
        yield* Effect.forEach(
          [
            thread(rust, project),
            message(rust, "rust", "assistant", "Rust rewrite notes"),
            thread(trust, project),
            message(trust, "trust", "user", "We trust the build"),
          ],
          projections.apply,
          { discard: true },
        );
        const { matches } = yield* search.search({ query: "rust" });
        assert.deepEqual(
          matches.map((match) => [match.threadId, (match.quality ?? 1) <= 0.3]),
          [
            [rust, false],
            [trust, true],
          ],
        );
        const cyrillic = ThreadId.make("thread:cyrillic");
        yield* Effect.forEach(
          [
            thread(cyrillic, project),
            message(cyrillic, "cyrillic", "user", "Обновить ПОИСК ΟΔΥΣΣΕΑΣ"),
          ],
          projections.apply,
          { discard: true },
        );
        // Without the indexes (an SQLite build without those FTS5 options) search scans instead.
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* sql`DROP TABLE orchestration_v2_message_cjk_search`;
        assert.deepEqual(yield* threadIds("検索"), [threadId]);
        assert.deepEqual(yield* threadIds("fts"), [threadId]);
        // lower() folds only ASCII, so a scan still matches other scripts in any case.
        for (const query of ["обновить поиск", "οδυσσεας"]) {
          assert.deepEqual(yield* threadIds(query), [cyrillic], query);
        }
      }),
  );
});

it.layer(layerTest)("ThreadSearch.searchOlderSettled", (it) => {
  it.effect("returns older settled title matches in scope, then older message hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:kestrel");
      const other = ProjectId.make("project:kestrel-other");
      yield* createProject(project);
      yield* createProject(other);
      const id = (name: string) => ThreadId.make(`thread:kestrel-${name}`);
      const old = at(10);
      yield* Effect.forEach(
        [
          thread(id("old"), project, { title: "Kestrel nest", settledAt: old }),
          thread(id("recent"), project, { title: "Kestrel nest", settledAt: at(50) }),
          thread(id("open"), project, { title: "Kestrel nest" }),
          thread(id("child"), project, { title: "Kestrel nest", subagentOf: id("old") }),
          thread(id("elsewhere"), other, { title: "Kestrel nest", settledAt: old }),
          thread(id("note"), project, { title: "Unrelated", settledAt: old }),
          thread(id("new-note"), project, { title: "Unrelated", settledAt: at(50) }),
          thread(id("archived"), project, {
            title: "Kestrel nest",
            settledAt: old,
            archivedAt: old,
          }),
          thread(id("archived-note"), project, {
            title: "Unrelated",
            settledAt: old,
            archivedAt: old,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const messageThreadIds = [id("new-note"), id("note"), id("archived-note"), id("old")];
      assert.sameMembers(
        [...(yield* search.searchOlderSettled({ query: "kestrel", before, messageThreadIds }))],
        [id("old"), id("elsewhere"), id("note")],
      );
      // The scope applies to titles and message hits; message hits follow the titles in order.
      assert.deepEqual(
        yield* search.searchOlderSettled({
          query: "kestrel",
          before,
          projectIds: [project],
          messageThreadIds: [id("elsewhere"), ...messageThreadIds],
        }),
        [id("old"), id("note")],
      );
      // A palette also matches the environment's name.
      assert.include(
        yield* search.searchOlderSettled({
          query: "laptop unrelated",
          before,
          environmentLabel: "Laptop",
          messageThreadIds: [],
        }),
        id("note"),
      );
      assert.notInclude(
        yield* search.searchOlderSettled({
          query: "laptop unrelated",
          before,
          messageThreadIds: [],
        }),
        id("note"),
      );
      // A renamed thread is scored by its new title on the next search.
      yield* projections.apply(
        thread(id("note"), project, { title: "Kestrel feathers", settledAt: old }),
      );
      assert.notInclude(
        yield* search.searchOlderSettled({ query: "unrelated", before, messageThreadIds: [] }),
        id("note"),
      );
      assert.include(
        yield* search.searchOlderSettled({ query: "feathers", before, messageThreadIds: [] }),
        id("note"),
      );
      // A thread linked to the issue a query names comes before one that only mentions it.
      yield* Effect.forEach(
        [
          thread(id("mentions-issue"), project, { title: "Kestrel 41 notes", settledAt: old }),
          thread(id("linked-issue"), project, {
            title: "Weekly notes",
            settledAt: old,
            issues: [
              {
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "pingdotgg/t3code",
                key: "41",
                projectId: project,
                url: "https://github.com/pingdotgg/t3code/issues/41",
                source: "manual",
                linkedAt: DateTime.formatIso(old),
                displayKey: "#41",
                title: "Crash on start",
              },
            ],
          }),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        yield* search.searchOlderSettled({ query: "#41", before, messageThreadIds: [] }),
        [id("linked-issue"), id("mentions-issue")],
      );
    }),
  );

  it.effect("returns every older message hit, which lists show in full", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:older-hits");
      yield* createProject(project);
      const ids = Array.from({ length: 8 }, (_, index) =>
        ThreadId.make(`thread:older-hit-${index}`),
      );
      yield* Effect.forEach(
        ids.map((id) => thread(id, project, { title: "Unrelated", settledAt: at(10) })),
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        yield* search.searchOlderSettled({
          query: "plover",
          before: DateTime.formatIso(at(30)),
          messageThreadIds: ids,
        }),
        ids,
      );
    }),
  );

  it.effect("matches the branch and linked pull requests, like the palette", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      yield* createProject(project);
      const pullRequest = (number: number): ThreadLinkedPullRequest => ({
        projectId: project,
        repository: "acme/heron",
        number,
        url: `https://github.com/acme/heron/pull/${number}`,
      });
      const branch = ThreadId.make("thread:heron-branch");
      const linked = ThreadId.make("thread:heron-linked");
      yield* Effect.forEach(
        [
          thread(branch, project, {
            title: "Heron",
            settledAt: at(10),
            branchPullRequest: pullRequest(4101),
          }),
          thread(linked, project, {
            title: "Heron",
            settledAt: at(10),
            linkedPullRequest: pullRequest(4202),
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const find = (query: string) =>
        search.searchOlderSettled({
          query,
          before: DateTime.formatIso(at(30)),
          messageThreadIds: [],
        });
      assert.deepEqual(yield* find("#4101"), [branch]);
      assert.deepEqual(yield* find("acme/heron#4202"), [linked]);
    }),
  );

  it.effect("reads older settled candidates once while typing and follows every change", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:falcon");
      yield* createProject(project);
      const id = (name: string) => ThreadId.make(`thread:falcon-${name}`);
      yield* Effect.forEach(
        [
          ...Array.from({ length: 12 }, (_, index) =>
            thread(id(`fix-${index}`), project, {
              title: `Fix auth falcon ${index % 3}`,
              settledAt: at(10),
              ...(index % 4 === 0 ? { createdBy: "agent" as const } : {}),
            }),
          ),
          message(id("fix-1"), "falcon-1", "user", "fix it", { minute: 4 }),
          message(id("fix-4"), "falcon-4", "user", "fix it", { minute: 2 }),
          thread(id("other"), project, { title: "Falcon feathers", settledAt: at(10) }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const traced = traceSqlRouting();
      const run = (
        query: string,
        options: {
          readonly projectIds?: ReadonlyArray<ProjectId>;
          readonly environmentLabel?: string;
          readonly before?: string;
        } = {},
      ) =>
        Effect.gen(function* () {
          const input = { query, before, messageThreadIds: [id("other")], ...options };
          const warm = yield* traced.trace(search.searchOlderSettled(input));
          const fresh = yield* (yield* ThreadSearch.make).searchOlderSettled(input);
          assert.deepEqual(warm, fresh, `warm and fresh results differ for "${query}"`);
          return warm;
        });
      // Typing in one project, then across every project: each scope reads its candidates once.
      for (const scope of [{ projectIds: [project] }, {}]) {
        for (const query of ["f", "fi", "fix", "fix ", "fix a", "fix auth", "falcon 1"]) {
          yield* run(query, scope);
        }
      }
      const extracts = traced.queries.filter(({ query }) =>
        /json_extract\(\s*threads\.payload_json,\s*'\$\.title'/.test(query),
      ).length;
      assert.equal(extracts, 2, "re-extracted older settled candidates for an unchanged database");
      assert.include(yield* run("fix auth", { projectIds: [project] }), id("fix-1"));
      // Scope (an empty one too), label and cut each read their own candidates.
      assert.deepEqual(yield* run("falcon", { projectIds: [] }), []);
      assert.include(yield* run("laptop falcon", { environmentLabel: "Laptop" }), id("fix-0"));
      assert.deepEqual(yield* run("falcon", { before: DateTime.formatIso(at(5)) }), []);
      // A rename, a direct project update and an archive show on the next search.
      yield* projections.apply(
        thread(id("other"), project, { title: "Osprey", settledAt: at(10) }),
      );
      assert.include(yield* run("osprey", { projectIds: [project] }), id("other"));
      yield* sql`UPDATE projection_projects SET title = 'Kestrel' WHERE project_id = ${project}`;
      assert.lengthOf(yield* run("kestrel", { projectIds: [project] }), 13);
      yield* projections.apply(
        thread(id("other"), project, { title: "Osprey", settledAt: at(10), archivedAt: at(11) }),
      );
      assert.notInclude(yield* run("osprey", { projectIds: [project] }), id("other"));
      // A search inside a transaction that rolls back leaves nothing of it for the next one.
      let inside: ReadonlyArray<ThreadId> = [];
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE projection_projects SET title = 'Heron' WHERE project_id = ${project}`;
            inside = yield* search.searchOlderSettled({
              query: "heron",
              before,
              projectIds: [project],
              messageThreadIds: [],
            });
            return yield* Effect.fail("rollback" as const);
          }),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "rollback");
      assert.lengthOf(inside, 12);
      assert.deepEqual(yield* run("heron", { projectIds: [project] }), []);
      assert.lengthOf(yield* run("kestrel", { projectIds: [project] }), 12);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreadsWithOlderSettledRows", (it) => {
  it.effect("adds older settled rows to message hits, or alone for titles only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const otherProject = ProjectId.make("project:plover-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const old = ThreadId.make("thread:plover-old");
      const recent = ThreadId.make("thread:plover-recent");
      yield* Effect.forEach(
        [
          thread(old, project, { title: "Plover nest", settledAt: at(10) }),
          thread(recent, project, { title: "Plover nest", settledAt: at(50) }),
          message(recent, "plover-note", "user", "a plover note", { minute: 2 }),
        ],
        projections.apply,
        { discard: true },
      );
      const run = (request: { readonly titlesOnly?: boolean }) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", olderSettledBefore: DateTime.formatIso(at(30)), ...request },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      const withMessages = yield* run({});
      assert.deepEqual(
        withMessages.matches.map((match) => match.threadId),
        [recent],
      );
      assert.equal(withMessages.snapshotSequence, 7);
      assert.deepEqual(
        withMessages.threads?.map((row) => row.id),
        [old],
      );
      const titles = yield* run({ titlesOnly: true });
      assert.deepEqual(titles.matches, []);
      assert.deepEqual(
        titles.threads?.map((row) => row.id),
        [old],
      );
      yield* Effect.forEach(
        Array.from({ length: 50 }, (_, index) => {
          const other = ThreadId.make(`thread:plover-other-${index}`);
          return [
            thread(other, otherProject),
            message(other, `plover-other-${index}`, "user", "plover", { minute: 3 }),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const searchMessages = (projectIds?: ReadonlyArray<ProjectId>) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", ...(projectIds === undefined ? {} : { projectIds }) },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      // Without the cut it is the plain message search.
      const unscoped = yield* searchMessages();
      assert.isUndefined(unscoped.threads);
      assert.lengthOf(unscoped.matches, 50);
      assert.notInclude(
        unscoped.matches.map((match) => match.threadId),
        recent,
      );
      assert.deepEqual(
        (yield* searchMessages([project])).matches.map((match) => match.threadId),
        [recent],
      );
      assert.deepEqual((yield* searchMessages([])).matches, []);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreads", (it) => {
  it.effect("keeps room for a message-only thread behind many titled ones", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:petrel");
      yield* createProject(project);
      const messageOnly = ThreadId.make("thread:petrel-message");
      yield* Effect.forEach(
        [
          thread(messageOnly, project),
          // The oldest message, so a cut taken before titles drop would lose it.
          message(messageOnly, "petrel-old", "user", "a petrel note", { minute: 1 }),
          ...Array.from({ length: 50 }, (_, index) => {
            const id = ThreadId.make(`thread:petrel-${index}`);
            return [
              thread(id, project, { title: `Petrel ${index}` }),
              message(id, `petrel-${index}`, "user", "petrel again", { minute: 2 }),
            ];
          }).flat(),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.searchThreads({ query: "petrel", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("leaves titled threads out before the hit limit", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:hit-limit");
      const messageOnly = ThreadId.make("thread:grebe-message");
      const titled = ThreadId.make("thread:grebe-titled");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "grebe-old", "user", "a grebe note", { minute: 1 }),
          thread(titled, project, { title: "Grebe" }),
        ],
        projections.apply,
        { discard: true },
      );
      // Newer hits than one read holds, all in the titled thread.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'grebe-titled-' || i, ${titled}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'grebe again')
        FROM n
      `;
      const { matches } = yield* search.searchThreads({ query: "grebe", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("ranks title matches like the palette, then message matches, within one project", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titles");
      const otherProject = ProjectId.make("project:titles-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const wordStart = ThreadId.make("thread:word-start");
      const midWord = ThreadId.make("thread:mid-word");
      const messageOnly = ThreadId.make("thread:message-only");
      const elsewhere = ThreadId.make("thread:elsewhere");
      yield* Effect.forEach(
        [
          thread(midWord, project, { title: "Fix oauth redirect" }),
          thread(wordStart, project, { title: "Clean up auth tokens" }),
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "message-only", "user", "the auth flow broke again"),
          thread(elsewhere, otherProject, { title: "Auth everywhere" }),
        ],
        projections.apply,
        { discard: true },
      );

      // Stronger message hits in another project must not use up this project's limit.
      yield* Effect.forEach(
        Array.from({ length: 55 }, (_, index) => {
          const busy = ThreadId.make(`thread:elsewhere-${index}`);
          return [
            thread(busy, otherProject),
            message(busy, `elsewhere-${index}`, "user", "auth auth auth"),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const result = yield* search.searchThreads({ query: "auth", projectId: project, limit: 3 });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.source]),
        [
          [wordStart, "title"],
          [midWord, "title"],
          [messageOnly, "user"],
        ],
      );
      // With one slot, an exact title keeps it.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 })).matches.map(
          (match) => match.threadId,
        ),
        [wordStart],
      );
      // Exact matching finds nothing, so one typo is forgiven.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "tokesn", projectId: project })).matches.map(
          (match) => match.title,
        ),
        ["Clean up auth tokens"],
      );

      // Repeated searches follow renames, project titles, hidden threads and the scope.
      const sql = yield* SqlClient.SqlClient;
      const titleIds = (query: string, projectId?: ProjectId) =>
        search
          .searchThreads({ query, ...(projectId === undefined ? {} : { projectId }) })
          .pipe(Effect.map(({ matches }) => matches.map((match) => match.threadId)));
      yield* projections.apply(thread(midWord, project, { title: "Fix redirect loop" }));
      assert.deepEqual(yield* titleIds("auth", project), [wordStart, messageOnly]);
      yield* sql`UPDATE projection_projects SET title = 'Kestrel' WHERE project_id = ${project}`;
      assert.sameMembers(yield* titleIds("kestrel", project), [wordStart, midWord, messageOnly]);
      yield* projections.apply(thread(wordStart, project, { archivedAt: at(5) }));
      assert.deepEqual(yield* titleIds("auth", project), [messageOnly]);
      assert.include(yield* titleIds("auth"), elsewhere);
    }),
  );

  it.effect("reads only the fields it scores from each candidate thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:wren");
      const narrow = ThreadId.make("thread:narrow");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(narrow, project, { title: "Narrow reads" }),
          thread(ThreadId.make("thread:narrow-other"), project, { title: "Other" }),
        ],
        projections.apply,
        { discard: true },
      );
      const traced = traceSqlRouting();
      const { matches } = yield* traced.trace(
        search.searchThreads({ query: "narrow", projectId: project }),
      );
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [narrow],
      );
      // Every payload_json must sit inside a JSON function; anything else selects the whole payload.
      const wholePayloadReads = traced.queries.filter(({ query }) =>
        /\bpayload_json\b/.test(query.replace(/\bjson_\w+\(\s*(?:\w+\.)?payload_json\b/g, "")),
      ).length;
      assert.equal(wholePayloadReads, 0, "searchThreads read whole thread payloads");
    }),
  );

  it.effect("finds a rare word or an exact phrase beside a two-character CJK word", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { search } = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:cjk-rare");
      yield* createProject(project);
      const phrase = ThreadId.make("thread:cjk-rare-phrase");
      const rare = ThreadId.make("thread:cjk-rare-word");
      const apart = ThreadId.make("thread:cjk-rare-apart");
      const crowd = ThreadId.make("thread:cjk-rare-crowd");
      yield* Effect.forEach(
        [
          thread(phrase, project),
          message(phrase, "cjk-rare-phrase", "user", "帆柱 quagga"),
          thread(rare, project),
          message(rare, "cjk-rare-word", "user", "帆柱を立てる zonkey"),
          thread(apart, project),
          message(apart, "cjk-rare-apart", "user", "帆と柱と zonkey"),
          thread(crowd, project),
        ],
        projections.apply,
        { discard: true },
      );
      // More newer messages than one read of an exact query takes, each with the words reversed.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10050)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        )
        SELECT 'cjk-rare-crowd-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '{"text":"quagga 帆柱"}', '帆柱'
        FROM n
      `;
      const run = (query: string) =>
        Effect.gen(function* () {
          const statements: string[] = [];
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                statements.push(String(span.attributes.get("db.query.text")));
              };
              return span;
            },
          });
          const { matches } = yield* search({ query }).pipe(Effect.withTracer(tracer));
          return {
            threads: matches.map((match) => match.threadId),
            merged: statements.some((statement) => statement.includes("INTERSECT")),
          };
        });

      assert.deepEqual((yield* run('"帆柱 quagga"')).threads, [phrase]);
      // A rare word's few hits are merged with the pair's; a common word's list is not read whole.
      assert.deepEqual(yield* run("帆柱 zonkey"), { threads: [rare], merged: true });
      const common = yield* run("帆柱 quagga");
      assert.sameMembers(common.threads, [crowd]);
      assert.isFalse(common.merged);
    }),
  );

  it.effect("finds full-width letters and Roman numerals beside a two-character CJK word", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { search } = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:cjk-width");
      yield* createProject(project);
      const texts = {
        chapter: "第ⅰ章 帆船",
        docker: "Docker 帆船",
        wide: "ｄｏｃｋｅｒ 帆船",
        abc: "ABC 帆船",
        wideAbc: "ａｂｃ 帆船",
      };
      for (const [name, text] of Object.entries(texts)) {
        const id = ThreadId.make(name);
        yield* projections.apply(thread(id, project));
        yield* projections.apply(message(id, `cjk-width-${name}`, "user", text));
      }
      const run = (query: string) =>
        Effect.gen(function* () {
          const statements: string[] = [];
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                statements.push(String(span.attributes.get("db.query.text")));
              };
              return span;
            },
          });
          const { matches } = yield* search({ query }).pipe(Effect.withTracer(tracer));
          return {
            threads: matches.map((match) => String(match.threadId)).toSorted(),
            merged: statements.some((statement) => statement.includes("INTERSECT")),
          };
        });
      assert.deepEqual(yield* run("第ⅰ章 帆船"), { threads: ["chapter"], merged: true });
      assert.deepEqual(yield* run("Ｄｏｃｋｅｒ 帆船"), {
        threads: ["docker", "wide"],
        merged: true,
      });
      assert.deepEqual(yield* run("ＡＢＣ 帆船"), { threads: ["abc", "wideAbc"], merged: true });
    }),
  );

  it.effect("an exact phrase beside a CJK word reads a bounded number of small pages", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { search } = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:cjk-bounded");
      const crowd = ThreadId.make("thread:cjk-bounded");
      yield* createProject(project);
      yield* projections.apply(thread(crowd, project));
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 21000)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        )
        SELECT 'cjk-bounded-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '{"text":"gopher 帆桁"}', '帆桁'
        FROM n
      `;
      let pages = 0;
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            if (String(span.attributes.get("db.query.text")).includes("fts_hits")) pages++;
          };
          return span;
        },
      });
      const { matches } = yield* search({ query: '"帆桁 gopher"' }).pipe(Effect.withTracer(tracer));
      assert.deepEqual(matches, []);
      // 20,000 messages, 500 at a time.
      assert.equal(pages, 40);
    }),
  );

  it.effect("finds every accented spelling of a rare word beside a two-character CJK word", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { search } = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:cjk-accents");
      const id = ThreadId.make("thread:cjk-accents");
      yield* createProject(project);
      yield* projections.apply(thread(id, project));
      const letters = [
        ...Array.from({ length: 0x250 - 0xc0 }, (_, offset) => String.fromCharCode(0xc0 + offset)),
        ...Array.from({ length: 0x100 }, (_, offset) => String.fromCharCode(0x1e00 + offset)),
      ].filter((letter) => /^[a-z]$/.test(foldSearchQuery(letter)));
      yield* Effect.forEach(
        letters,
        (letter, index) =>
          projections.apply(
            message(id, `cjk-accents-${index}`, "user", `q${letter.toLowerCase()}q 帆船`),
          ),
        { discard: true },
      );
      for (const [base, spellings] of Map.groupBy(letters, foldSearchQuery)) {
        const { matches } = yield* search({ query: `q${base}q 帆船` });
        assert.equal(matches[0]?.hits, spellings.length, base);
      }
    }),
  );

  it.effect("finds Han letters outside the Basic Multilingual Plane by pair", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { search } = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:rare-han");
      yield* createProject(project);
      const texts = { family: "新𠮷野家の丼", both: "看板は𠮷𠮷", apart: "𠮷と野" };
      for (const [name, text] of Object.entries(texts)) {
        const id = ThreadId.make(`thread:rare-han-${name}`);
        yield* projections.apply(thread(id, project));
        yield* projections.apply(message(id, `rare-han-${name}`, "user", text));
      }
      const crowd = ThreadId.make("thread:rare-han-crowd");
      yield* projections.apply(thread(crowd, project));
      // Past what a search without the index scans.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20001)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        SELECT 'rare-han-crowd-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"ok"}'
        FROM n
      `;
      const found = (query: string) =>
        Effect.map(search({ query }), ({ matches }) => matches.map((match) => match.threadId));
      assert.deepEqual(yield* found("𠮷野"), ["thread:rare-han-family"]);
      assert.deepEqual(yield* found("新𠮷"), ["thread:rare-han-family"]);
      assert.deepEqual(yield* found("𠮷𠮷"), ["thread:rare-han-both"]);
    }),
  );

  it.effect("finds a two-character CJK word in any message, however many newer ones hold it", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:cjk-index");
      yield* createProject(project);
      const zh = ThreadId.make("thread:cjk-zh");
      const ko = ThreadId.make("thread:cjk-ko");
      const crowd = ThreadId.make("thread:cjk-crowd");
      yield* Effect.forEach(
        [
          thread(zh, project),
          message(zh, "cjk-zh", "user", "把服务部署到生产环境 deploy pipeline"),
          thread(ko, project),
          message(ko, "cjk-ko", "user", "검색 기능을 빠르게 개선"),
          thread(crowd, project),
        ],
        projections.apply,
        { discard: true },
      );
      // More newer messages holding only the pair than any limit on hits or scanned rows, in a
      // thread search shows: the word beside the pair is checked before hits are cut off.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25000)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        )
        SELECT 'cjk-crowd-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"部署"}', '部署'
        FROM n
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      assert.deepEqual(yield* threadIds("部署"), [crowd]);
      assert.deepEqual(yield* threadIds("검색"), [ko]);
      assert.deepEqual(yield* threadIds("deploy 部署"), [zh]);
      // Longer CJK words read the pair index too when a query also holds a two-character one.
      assert.deepEqual(yield* threadIds("生产环境 服务"), [zh]);
      assert.deepEqual(yield* threadIds("pipeline 검색"), []);

      // A message is found once it settles, and by its new text only after an edit.
      const ja = ThreadId.make("thread:cjk-ja");
      yield* projections.apply(thread(ja, project));
      yield* projections.apply(message(ja, "cjk-ja", "assistant", "人々の", { streaming: true }));
      assert.deepEqual(yield* threadIds("人々"), []);
      yield* projections.apply(message(ja, "cjk-ja", "assistant", "人々の画面"));
      assert.deepEqual(yield* threadIds("人々"), [ja]);
      yield* projections.apply(message(ja, "cjk-ja", "assistant", "利用者の設定"));
      assert.deepEqual(yield* threadIds("人々"), []);
      assert.deepEqual(yield* threadIds("設定"), [ja]);

      // The pair index follows a thread out of and back into search, and a rebuild refills it.
      yield* projections.apply(thread(zh, project, { archivedAt: at(3) }));
      assert.deepEqual(yield* threadIds("deploy 部署"), []);
      yield* projections.apply(thread(zh, project));
      assert.deepEqual(yield* threadIds("deploy 部署"), [zh]);
      yield* sql`
        INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
        VALUES ('delete-all')
      `;
      assert.deepEqual(yield* threadIds("검색"), []);
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* threadIds("검색"), [ko]);
    }),
  );

  it.effect("finds two-character words with 々, 〆 and 〇 inside a run of letters", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:cjk-marks");
      yield* createProject(project);
      const texts = { 〆切: "提出〆切の通知", 〇〇: "担当の〇〇さん", 人々: "村の人々の声" };
      for (const [query, text] of Object.entries(texts)) {
        const id = ThreadId.make(`thread:cjk-marks-${query}`);
        yield* projections.apply(thread(id, project));
        yield* projections.apply(message(id, `cjk-marks-${query}`, "user", text));
        const { matches } = yield* search.search({ query });
        assert.deepEqual(
          matches.map((match) => [match.threadId, match.snippet]),
          [[id, text]],
          query,
        );
      }
    }),
  );

  it.effect("a rebuild repairs the pairs of messages an older build wrote", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:cjk-older-build");
      const id = ThreadId.make("thread:cjk-older-build");
      yield* createProject(project);
      yield* projections.apply(thread(id, project));
      yield* projections.apply(message(id, "older-edited", "user", "古い鉱脈"));
      yield* projections.apply(message(id, "older-cleared", "user", "灯台"));
      yield* projections.apply(message(id, "older-untouched", "user", "氷河"));
      // The upsert of a build before migration 156, which does not know cjk_bigrams.
      const upsert = (messageId: string, text: string) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
          payload_json, search_text
        ) VALUES (
          ${messageId}, ${id}, NULL, NULL, 'user', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', ${text}, 'createdBy', 'user'), NULL
        )
        ON CONFLICT(message_id) DO UPDATE SET
          thread_id = excluded.thread_id, run_id = excluded.run_id, node_id = excluded.node_id,
          role = excluded.role, streaming = excluded.streaming, created_at = excluded.created_at,
          updated_at = excluded.updated_at, payload_json = excluded.payload_json,
          search_text = excluded.search_text
      `;
      yield* upsert("older-inserted", "新しい温泉");
      yield* upsert("older-edited", "新しい渓谷");
      yield* upsert("older-cleared", "lighthouse");
      const found = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.messageId)));
      assert.deepEqual(yield* found("温泉"), []);
      assert.deepEqual(yield* found("渓谷"), []);

      yield* sql`CREATE TEMP TABLE pair_writes (message_id TEXT)`;
      yield* sql`
        CREATE TEMP TRIGGER log_pair_writes
        AFTER UPDATE ON main.orchestration_v2_projection_messages
        BEGIN INSERT INTO pair_writes VALUES (new.message_id); END
      `;
      yield* rebuildMessageSearch(sql);
      yield* sql`DROP TRIGGER log_pair_writes`;
      assert.deepEqual(yield* found("温泉"), [MessageId.make("older-inserted")]);
      assert.deepEqual(yield* found("渓谷"), [MessageId.make("older-edited")]);
      assert.deepEqual(yield* found("鉱脈"), []);
      assert.deepEqual(yield* found("氷河"), [MessageId.make("older-untouched")]);
      assert.deepEqual(
        yield* sql`SELECT cjk_bigrams FROM orchestration_v2_projection_messages
          WHERE message_id = 'older-cleared'`,
        [{ cjk_bigrams: null }],
      );
      assert.deepEqual(yield* sql`SELECT message_id FROM pair_writes ORDER BY message_id`, [
        { message_id: "older-cleared" },
        { message_id: "older-edited" },
        { message_id: "older-inserted" },
      ]);

      // The index still follows messages written after the rebuild.
      yield* projections.apply(message(id, "older-edited", "user", "次の砂丘"));
      assert.deepEqual(yield* found("砂丘"), [MessageId.make("older-edited")]);
      assert.deepEqual(yield* found("渓谷"), []);
    }),
  );

  it.effect("finds words of a message that stores kana voicing marks apart", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:taken-apart");
      yield* createProject(project);
      const text = "このパッケージのバグを直す 部署";
      const composed = ThreadId.make("thread:composed");
      const apart = ThreadId.make("thread:apart");
      yield* Effect.forEach(
        [
          thread(composed, project),
          message(composed, "composed", "user", text),
          thread(apart, project),
          message(apart, "apart", "user", text.normalize("NFD")),
        ],
        projections.apply,
        { discard: true },
      );
      const assertFound = Effect.forEach(
        [
          "バグ",
          "パッケージ",
          "バグを直す",
          "このパッケージ バグを直す",
          '"このパッケージのバグを直す 部署"',
          // Beside a two-character word, the longer one is checked as a substring.
          "部署 パッケージ",
          "部署 パ",
          "パッケージ".normalize("NFD"),
        ],
        (query) =>
          search.search({ query }).pipe(
            Effect.map(({ matches }) =>
              assert.sameMembers(
                matches.map((match) => match.threadId),
                [composed, apart],
                query,
              ),
            ),
          ),
        { discard: true },
      );
      yield* assertFound;
      // A voicing mark still tells two words apart.
      assert.deepEqual((yield* search.search({ query: "ハッケーシ" })).matches, []);
      yield* sql`DROP TABLE orchestration_v2_message_search`;
      yield* assertFound;
    }),
  );
});

it.effect("starts snippets a few words before the match so one line shows it", () =>
  Effect.sync(() => {
    const snippet = (text: string, word: string) =>
      ThreadSearch.buildSearchSnippet(text, text.indexOf(word));
    const long = `${"lead ".repeat(60)}the NEEDLE sits here ${"tail ".repeat(60)}`;
    const cut = snippet(long, "NEEDLE");
    assert.isAtMost(cut.length, 240);
    assert.match(cut, /^…(lead ){2,4}the NEEDLE sits here/);
    assert.isTrue(cut.endsWith("…"));
    // Whitespace collapses only in the shown part, so the offset still lands.
    assert.match(snippet(`${"word\n\n  ".repeat(60)}un café`, "café"), /un café$/);
    // A cut never splits an emoji's surrogate pair.
    assert.notMatch(
      snippet(`x${"🚀".repeat(200)}needle`, "needle"),
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
    assert.equal(snippet(`needle${" ".repeat(473)}🚀 tail`, "needle"), "needle 🚀…");
    assert.equal(snippet(`match${" ".repeat(474)}🇺🇸 🇫🇷 rest`, "match"), "match 🇺🇸…");
    assert.equal(snippet(`match${" ".repeat(470)}👨‍👩‍👧 rest`, "match"), "match 👨‍👩‍👧…");
    assert.equal(snippet(`needle${" ".repeat(473)}\r\n`, "needle"), "needle");
    // Nor before a mark or skin tone that would lose the character it belongs to.
    const thai = "ภาษาไทยเขียนต่อกันไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้";
    assert.equal(snippet(thai, "ค้นหา"), "…นไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้");
    assert.equal(snippet(`${"👍🏽".repeat(10)}OKneedle`, "needle"), `…${"👍🏽".repeat(5)}OKneedle`);
    assert.equal(snippet(`x${"👩‍💻".repeat(6)}--needle`, "needle"), `…${"👩‍💻".repeat(4)}--needle`);
    assert.equal(snippet(`start${"🇨🇦".repeat(8)}--needle`, "needle"), `…${"🇨🇦".repeat(5)}--needle`);
    assert.match(snippet(`${"\u0600".repeat(300)}needle`, "needle"), /needle/);
    // Nor after half a flag or a joined emoji, which would draw as a different character.
    const flagCut = snippet(`needle${"a".repeat(230)}🇧🇩 tail`, "needle");
    assert.equal(flagCut, `needle${"a".repeat(230)}…`);
    const familyCut = snippet(`needle${"a".repeat(228)}👨\u200d👩\u200d👧 tail`, "needle");
    assert.equal(familyCut, `needle${"a".repeat(228)}…`);
    // Emphasis and code marks go, as the thread shows the text.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Use **bold** and `code` here", 0),
      "Use bold and code here",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Call __init__ first", 0), "Call __init__ first");
    // Stars that are not a bold pair stay: in code, around spaces, or alone in a glob.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Lint `src/**/*.ts` and **/*.tsx files", 0),
      "Lint src/**/*.ts and **/*.tsx files",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("Is `2**10` or 2 ** 10 slow, **really**?", 0),
      "Is 2**10 or 2 ** 10 slow, really?",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("```py\nf(**kwargs)\n```\n\n**/a and **b**", 0),
      "py f(**kwargs) **/a and b",
    );
    // An unpaired backtick is literal text; an unclosed fence opening a line still goes.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Press ` then ``` to open the console", 0),
      "Press ` then ``` to open the console",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Run:\n   ```sh\nls -la", 0), "Run: sh ls -la");
    // A bold span reaching past either end of the excerpt still loses its marks.
    const longBold = `**needle ${"important text ".repeat(40)}end**`;
    assert.match(snippet(longBold, "needle"), /^needle important text /);
    assert.equal(
      snippet(`Remember: **always run the formatter before the needle change** ok`, "needle"),
      "…formatter before the needle change ok",
    );
    assert.equal(
      snippet(`\`f(**a, ${"x".repeat(40)} needle **b)\` ok`, "needle"),
      "…needle **b) ok",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet(
        '| Write marmot docs | <input type="checkbox" checked disabled> |',
        0,
      ),
      "| Write marmot docs | |",
    );
    // Short text still moves a late match into view.
    assert.equal(snippet(`${"word ".repeat(20)}needle`, "needle"), "…word word word word needle");
  }),
);

it("starts snippets near the match after a long run of Han text", () => {
  const prefix = "漢".repeat(10_000);
  assert.equal(
    ThreadSearch.buildSearchSnippet(`${prefix}needle`, prefix.length),
    `…${"漢".repeat(24)}needle`,
  );

  const text = `${prefix}${"🇦🇧".repeat(7)}--needle`;
  assert.equal(
    ThreadSearch.buildSearchSnippet(text, text.indexOf("needle")),
    `…${"🇦🇧".repeat(5)}--needle`,
  );
});

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-search-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "reader", "user", "needle on the reader")],
        projections.apply,
        { discard: true },
      );

      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* search.search({ query: "needle" });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.matches.map((match) => match.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("keeps bracketed source text intact and still resolves a trailing inline link", () => {
  const code = "const rows = [a[0], b[1]]; // [docs] [ref]";
  assert.equal(plainSearchText(code), code);
  assert.isNull(readableSearchText(code));
  assert.equal(plainSearchText(code + " [docs](./guide.md)"), code + " docs");
  assert.equal(readableSearchText("See [the plan](./plan.md) now"), "See the plan now");
});

it.each([
  ["code over a line break", "`a\nb\\_c\nd` e\\_f", "`a\nb\\_c\nd` e_f"],
  ["code over CRLF", "`a\r\nb\\_c\r\nd` e\\_f", "`a\r\nb\\_c\r\nd` e_f"],
  ["a stray backtick before a blank line", "`a\n\nb\\_c`", "`a\n\nb_c`"],
  ["a stray backtick in a heading", "# `a\nb\\_c`", "# `a\nb_c`"],
])("decodes escapes outside inline code only: %s", (_name, text, expected) => {
  assert.equal(plainSearchText(text), expected);
});
