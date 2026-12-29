import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  REPLY_SUGGESTION_MAX_CHARS,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { makeGuestProjection } from "../guest/guestProjection.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  isThreadEligibleForReplySuggestions,
  validateReplySuggestions,
} from "./runReplySuggestions.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");
const projectId = ProjectId.make("project:reply-suggestions");
const threadId = ThreadId.make("thread:reply-suggestions");
const runId = RunId.make("run:reply-suggestions");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const makeThread = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId,
  title: "Reply suggestions",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const makeRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet" },
  providerThreadId: null,
  userMessageId: MessageId.make("message:1"),
  rootNodeId: NodeId.make("node:1"),
  activeAttemptId: null,
  status: "running",
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

it("validates count, length, emptiness, duplicates, invisible chars, and emoji sequences", () => {
  expect(validateReplySuggestions([" OK ", "Wait", "Show diff"])).toEqual(
    Result.succeed(["OK", "Wait", "Show diff"]),
  );
  expect(validateReplySuggestions(["Run   tests"])).toEqual(Result.succeed(["Run tests"]));
  expect(validateReplySuggestions(["👨‍👩‍👧‍👦 Team", "👍🏽 Ship it", "👩🏽‍💻 Review"])).toEqual(
    Result.succeed(["👨‍👩‍👧‍👦 Team", "👍🏽 Ship it", "👩🏽‍💻 Review"]),
  );
  expect(validateReplySuggestions(["❤️ Love it", "❤︎ Plain heart", "1️⃣ Option 1"])).toEqual(
    Result.succeed(["❤️ Love it", "❤︎ Plain heart", "1️⃣ Option 1"]),
  );
  expect(validateReplySuggestions(["🇯🇵 Japan", "🏴󠁧󠁢󠁥󠁮󠁧󠁿 England"])).toEqual(
    Result.succeed(["🇯🇵 Japan", "🏴󠁧󠁢󠁥󠁮󠁧󠁿 England"]),
  );
  expect(validateReplySuggestions(["x".repeat(REPLY_SUGGESTION_MAX_CHARS)])).toEqual(
    Result.succeed(["x".repeat(REPLY_SUGGESTION_MAX_CHARS)]),
  );

  for (const invalid of [
    [],
    ["a", "b", "c", "d"],
    [""],
    ["   "],
    ["\u200B"],
    ["O\u200BK"],
    ["O\u200DK"],
    ["OK", "O\u200DK"],
    ["OK\uFE0F"],
    ["OK\uFE0E"],
    ["1\uFE0F"],
    ["1\uFE0E"],
    ["❤️\uFE0F"],
    ["\uFEFF"],
    ["soft\u00ADhyphen"],
    ["ltr\u200Emark"],
    ["rtl\u200Fmark"],
    ["alm\u061Cmark"],
    ["\u200D"],
    ["\uFE0E"],
    ["\uFE0F"],
    [" \u200D\uFE0F "],
    ["x".repeat(REPLY_SUGGESTION_MAX_CHARS + 1)],
    ["OK", "ok"],
    ["OK", " OK "],
    ["Run  tests", "Run tests"],
    ["line1\nline2"],
    ["OK\n"],
    ["\nOK"],
    ["tab\there"],
    ["null\u0000byte"],
    ["bidi\u202Espoof"],
    ["ok\r"],
  ]) {
    expect(Result.isFailure(validateReplySuggestions(invalid))).toBe(true);
  }
});

it("excludes delegated children, subagents, and workflow steps from reply suggestions", () => {
  expect(isThreadEligibleForReplySuggestions(makeThread())).toBe(true);
  expect(
    isThreadEligibleForReplySuggestions(
      makeThread({
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("parent"),
          sideChat: true,
        },
      }),
    ),
  ).toBe(true);
  expect(
    isThreadEligibleForReplySuggestions(
      makeThread({
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-1"),
          threadId: ThreadId.make("parent"),
          title: "Parent",
        },
      }),
    ),
  ).toBe(false);
  expect(
    isThreadEligibleForReplySuggestions(
      makeThread({
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent"),
        },
      }),
    ),
  ).toBe(false);
  expect(
    isThreadEligibleForReplySuggestions(
      makeThread({
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: null,
          rootThreadId: ThreadId.make("parent"),
          workflowStep: true,
        },
      }),
    ),
  ).toBe(false);
});

const projectionLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect(
  "persists, replaces, and preserves replySuggestions across run.updated in SQLite without migrations",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const thread = makeThread();
      const baseRun = makeRun();
      const first = { replies: ["OK", "Wait"], updatedAt: "2026-04-20T00:00:01.000Z" };
      const second = { replies: ["Continue"], updatedAt: "2026-04-20T00:00:02.000Z" };

      const event = (
        id: string,
        type: "thread.created" | "run.created" | "run.updated",
        payload: OrchestrationV2AppThread | OrchestrationV2Run,
      ): OrchestrationV2DomainEvent =>
        ({
          id: EventId.make(id),
          type,
          threadId,
          runId: type === "thread.created" ? undefined : runId,
          providerInstanceId,
          occurredAt: now,
          payload,
        }) as OrchestrationV2DomainEvent;

      yield* store.apply(event("ev-1", "thread.created", thread));
      yield* store.apply(event("ev-2", "run.created", baseRun));
      yield* store.apply(event("ev-3", "run.updated", { ...baseRun, replySuggestions: first }));
      expect((yield* store.getThreadRecords(threadId, ["runs"])).runs[0]?.replySuggestions).toEqual(
        first,
      );

      // A second update replaces the first suggestions on the same run.
      yield* store.apply(event("ev-4", "run.updated", { ...baseRun, replySuggestions: second }));
      expect((yield* store.getThreadRecords(threadId, ["runs"])).runs[0]?.replySuggestions).toEqual(
        second,
      );

      // A lifecycle completion write without replySuggestions preserves the stored suggestions.
      yield* store.apply(
        event("ev-5", "run.updated", { ...baseRun, status: "completed", completedAt: now }),
      );
      const persisted = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0];
      expect(persisted?.status).toBe("completed");
      expect(persisted?.replySuggestions).toEqual(second);
    }).pipe(Effect.provide(projectionLayer)),
);

it("strips replySuggestions from guest share projections", () => {
  const guest = makeGuestProjection("secret-key", threadId);
  const runWithSuggestions = makeRun({
    status: "completed",
    completedAt: now,
    replySuggestions: { replies: ["OK", "Wait"], updatedAt: "2026-04-20T00:00:01.000Z" },
  });
  const projected = guest.event({
    id: EventId.make("ev-guest"),
    type: "run.updated",
    threadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: runWithSuggestions,
  } as OrchestrationV2DomainEvent);
  expect(projected?.type).toBe("run.updated");
  if (projected?.type === "run.updated") {
    expect(projected.payload.replySuggestions).toBeUndefined();
  }
});

it.effect("ThreadManagementService.suggestRunReplies validates caller state and dispatches", () =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    let currentThread = makeThread();
    let currentRuns: ReadonlyArray<OrchestrationV2Run> = [makeRun()];

    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) => {
            dispatched.push(command);
            return Effect.succeed({
              commandId: command.commandId,
              sequence: dispatched.length,
              storedEvents: [],
            });
          },
          getThreadRecords: () =>
            Effect.succeed({
              thread: currentThread,
              runs: [...currentRuns],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
          getByCommandId: () => Effect.succeedNone,
        }),
      ),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );

    const accepted = yield* service.suggestRunReplies({
      threadId,
      runId,
      commandId: CommandId.make("cmd:1"),
      providerInstanceId,
      replies: [" OK ", "Wait"],
    });
    expect(accepted).toEqual({ runId, replies: ["OK", "Wait"] });
    expect(dispatched).toEqual([
      {
        type: "run.reply-suggestions.set",
        commandId: CommandId.make("cmd:1"),
        threadId,
        runId,
        providerInstanceId,
        replies: ["OK", "Wait"],
      },
    ]);

    // Rejects another provider instance.
    const wrongProvider = yield* service
      .suggestRunReplies({
        threadId,
        runId,
        commandId: CommandId.make("cmd:2"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(wrongProvider._tag).toBe("ThreadManagementReplySuggestionsRejectedError");

    // Rejects when the verified caller run finished even if a newer run is active.
    const newerRunId = RunId.make("run:reply-suggestions:2");
    currentRuns = [
      makeRun({ status: "completed", completedAt: now }),
      makeRun({ id: newerRunId, ordinal: 2, status: "running" }),
    ];
    const staleCallerRun = yield* service
      .suggestRunReplies({
        threadId,
        runId,
        commandId: CommandId.make("cmd:3"),
        providerInstanceId,
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(staleCallerRun._tag).toBe("ThreadManagementReplySuggestionsRejectedError");
    expect(dispatched).toHaveLength(1);

    // Rejects delegated child threads even while running.
    currentRuns = [makeRun({ status: "running" })];
    currentThread = makeThread({
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("parent"),
        title: "Parent",
      },
    });
    const delegated = yield* service
      .suggestRunReplies({
        threadId,
        runId,
        commandId: CommandId.make("cmd:4"),
        providerInstanceId,
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(delegated._tag).toBe("ThreadManagementReplySuggestionsRejectedError");
  }),
);

const orchestratorInstanceId = ProviderInstanceId.make("codex");
const orchestratorModelSelection = { instanceId: orchestratorInstanceId, model: "gpt-5.1-codex" };
const stubAdapter = {
  instanceId: orchestratorInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for reply suggestion dispatch checks"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeOrchestratorTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "reply-suggestions" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
};

const seedCompletedRunWithSuggestions = (
  targetThreadId: ThreadId,
  sourceRunId: RunId,
  replies: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${targetThreadId}`),
      threadId: targetThreadId,
      projectId,
      title: "Reply suggestions concurrency",
      modelSelection: orchestratorModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const completedRun: OrchestrationV2Run = {
      id: sourceRunId,
      threadId: targetThreadId,
      ordinal: 1,
      providerInstanceId: orchestratorInstanceId,
      modelSelection: orchestratorModelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`msg-seed:${targetThreadId}`),
      rootNodeId: NodeId.make(`node-seed:${targetThreadId}`),
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      replySuggestions: {
        replies,
        updatedAt: "2026-04-20T00:00:01.000Z",
      },
    };
    yield* store.apply({
      id: EventId.make(`ev-seed-run:${targetThreadId}`),
      type: "run.created",
      threadId: targetThreadId,
      runId: sourceRunId,
      providerInstanceId: orchestratorInstanceId,
      occurredAt: now,
      payload: completedRun,
    } as OrchestrationV2DomainEvent);
  });

it.effect(
  "accepts only one concurrent reply-suggestion send across devices, keeps retries idempotent, and rejects stale sends without persisting",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const targetThreadId = ThreadId.make("thread:concurrent-reply");
      const sourceRunId = RunId.make("run:concurrent-source");
      yield* seedCompletedRunWithSuggestions(targetThreadId, sourceRunId, ["OK", "Wait"]);

      const sendReply = (commandId: string, messageId: string, reply = "OK", text = reply) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          createdBy: "user",
          creationSource: "web",
          threadId: targetThreadId,
          messageId: MessageId.make(messageId),
          text,
          attachments: [],
          replySuggestion: { sourceRunId, reply },
          dispatchMode: { type: "start_immediately" },
        });

      // Two devices click the same suggestion concurrently.
      const exits = yield* Effect.forEach(
        [
          { commandId: "cmd:device-a", messageId: "msg:device-a" },
          { commandId: "cmd:device-b", messageId: "msg:device-b" },
        ],
        (attempt) => Effect.exit(sendReply(attempt.commandId, attempt.messageId)),
        { concurrency: "unbounded" },
      );

      const winners = exits.filter(Exit.isSuccess);
      const losers = exits.filter(Exit.isFailure);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      const loserError = Cause.findErrorOption(losers[0]!.cause);
      expect(loserError._tag).toBe("Some");
      if (loserError._tag === "Some") {
        expect(loserError.value._tag).toBe("OrchestratorDispatchError");
      }

      const afterRace = yield* store.getThreadRecords(targetThreadId, ["runs", "messages"]);
      expect(afterRace.runs).toHaveLength(2);
      expect(afterRace.messages).toHaveLength(1);

      // Replaying the winning commandId (e.g. lost response retry) succeeds without a second message.
      const winningAttempt = Exit.isSuccess(exits[0]!)
        ? {
            commandId: "cmd:device-a",
            messageId: "msg:device-a",
            sequence: exits[0]!.value.sequence,
          }
        : {
            commandId: "cmd:device-b",
            messageId: "msg:device-b",
            sequence: winners[0]!.value.sequence,
          };
      const retry = yield* sendReply(winningAttempt.commandId, winningAttempt.messageId);
      expect(retry.sequence).toBe(winningAttempt.sequence);
      const afterRetry = yield* store.getThreadRecords(targetThreadId, ["runs", "messages"]);
      expect(afterRetry.runs).toHaveLength(2);
      expect(afterRetry.messages).toHaveLength(1);

      // Sending a suggestion that was not offered or mismatched text fails without persisting.
      const mismatchThreadId = ThreadId.make("thread:mismatch-reply");
      const mismatchRunId = RunId.make("run:mismatch-source");
      yield* seedCompletedRunWithSuggestions(mismatchThreadId, mismatchRunId, ["OK"]);

      const notOffered = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:not-offered"),
          createdBy: "user",
          creationSource: "web",
          threadId: mismatchThreadId,
          messageId: MessageId.make("msg:not-offered"),
          text: "Different",
          attachments: [],
          replySuggestion: { sourceRunId: mismatchRunId, reply: "Different" },
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.flip);
      expect(notOffered._tag).toBe("OrchestratorDispatchError");

      const textMismatch = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:text-mismatch"),
          createdBy: "user",
          creationSource: "web",
          threadId: mismatchThreadId,
          messageId: MessageId.make("msg:text-mismatch"),
          text: "Injected text",
          attachments: [],
          replySuggestion: { sourceRunId: mismatchRunId, reply: "OK" },
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.flip);
      expect(textMismatch._tag).toBe("OrchestratorDispatchError");

      const afterRejects = yield* store.getThreadRecords(mismatchThreadId, ["runs", "messages"]);
      expect(afterRejects.runs).toHaveLength(1);
      expect(afterRejects.messages).toHaveLength(0);
    }).pipe(Effect.provide(makeOrchestratorTestLayer())),
);

it.effect(
  "allows one queued reply suggestion behind idle onReturn compaction and rejects a second",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const targetThreadId = ThreadId.make("thread:compact-reply");
      const sourceRunId = RunId.make("run:compact-source");
      yield* seedCompletedRunWithSuggestions(targetThreadId, sourceRunId, ["OK"]);

      // Long-idle Claude session compacts first before queuing the suggested reply.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:idle-compact"),
        createdBy: "user",
        creationSource: "web",
        threadId: targetThreadId,
        messageId: MessageId.make("msg:idle-compact"),
        text: "/compact",
        idleCompaction: "onReturn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });

      // Two devices concurrently queue the suggested reply behind /compact; only one lands.
      const exits = yield* Effect.forEach(
        [
          { commandId: "cmd:queued-a", messageId: "msg:queued-a" },
          { commandId: "cmd:queued-b", messageId: "msg:queued-b" },
        ],
        (attempt) =>
          Effect.exit(
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(attempt.commandId),
              createdBy: "user",
              creationSource: "web",
              threadId: targetThreadId,
              messageId: MessageId.make(attempt.messageId),
              text: "OK",
              attachments: [],
              replySuggestion: { sourceRunId, reply: "OK" },
              dispatchMode: { type: "queue_after_active" },
            }),
          ),
        { concurrency: "unbounded" },
      );

      expect(exits.filter(Exit.isSuccess)).toHaveLength(1);
      expect(exits.filter(Exit.isFailure)).toHaveLength(1);
      const after = yield* store.getThreadRecords(targetThreadId, ["runs", "messages"]);
      // sourceRun + /compact run + 1 queued reply run
      expect(after.runs).toHaveLength(3);
      expect(after.messages.map((message) => message.text)).toEqual(["/compact", "OK"]);
    }).pipe(Effect.provide(makeOrchestratorTestLayer())),
);
