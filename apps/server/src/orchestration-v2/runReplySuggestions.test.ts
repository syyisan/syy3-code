import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  REPLY_SUGGESTION_MAX_CHARS,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { makeGuestProjection } from "../guest/guestProjection.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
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

it("validates count, length, emptiness, duplicates, and control characters", () => {
  expect(validateReplySuggestions([" OK ", "Wait", "Show diff"])).toEqual(
    Result.succeed(["OK", "Wait", "Show diff"]),
  );
  expect(validateReplySuggestions(["x".repeat(REPLY_SUGGESTION_MAX_CHARS)])).toEqual(
    Result.succeed(["x".repeat(REPLY_SUGGESTION_MAX_CHARS)]),
  );

  for (const invalid of [
    [],
    ["a", "b", "c", "d"],
    [""],
    ["   "],
    ["x".repeat(REPLY_SUGGESTION_MAX_CHARS + 1)],
    ["OK", "ok"],
    ["OK", " OK "],
    ["line1\nline2"],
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
        commandId: CommandId.make("cmd:2"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(wrongProvider._tag).toBe("ThreadManagementReplySuggestionsRejectedError");

    // Rejects when no active run exists.
    currentRuns = [makeRun({ status: "completed", completedAt: now })];
    const inactive = yield* service
      .suggestRunReplies({
        threadId,
        commandId: CommandId.make("cmd:3"),
        providerInstanceId,
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(inactive._tag).toBe("ThreadManagementReplySuggestionsRejectedError");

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
        commandId: CommandId.make("cmd:4"),
        providerInstanceId,
        replies: ["OK"],
      })
      .pipe(Effect.flip);
    expect(delegated._tag).toBe("ThreadManagementReplySuggestionsRejectedError");
  }),
);
