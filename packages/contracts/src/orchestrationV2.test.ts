import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  userInputAnswerEntries,
  OrchestrationV2Command,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
} from "./index.ts";
import { ThreadTurnRepositoryDiff } from "./checkpointDiff.ts";
import {
  latestProviderTurnForAttempt,
  OrchestrationV2CheckpointFileSummary,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2FileSearchResult,
  repositoryRewindCheckpoint,
  OrchestrationV2CheckpointScopeJson,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2RunJson,
  OrchestrationV2RpcSchemas,
  OrchestrationV2SettledDelegation,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShellJson,
  OrchestrationV2SubagentJson,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  isSideChatBusyRefusal,
  SIDE_CHAT_BUSY_REFUSAL,
  withMessageSenderNote,
} from "./orchestrationV2.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");

const decodeOrchestrationV2TurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const encodeOrchestrationV2TurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeOrchestrationV2Subagent = Schema.decodeUnknownSync(OrchestrationV2Subagent);
const decodeCheckpointFileSummary = Schema.decodeSync(OrchestrationV2CheckpointFileSummary);
const encodeOrchestrationV2SubagentJson = Schema.encodeSync(OrchestrationV2SubagentJson);
const decodeOrchestrationV2ProviderThreadJson = Schema.decodeUnknownSync(
  OrchestrationV2ProviderThreadJson,
);
const encodeOrchestrationV2ProviderThreadJson = Schema.encodeSync(
  OrchestrationV2ProviderThreadJson,
);
const decodeOrchestrationV2ProviderThread = Schema.decodeUnknownSync(OrchestrationV2ProviderThread);
const encodeThreadHistoryPage = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeOrchestrationV2ProviderCapabilities = Schema.decodeUnknownSync(
  OrchestrationV2ProviderCapabilities,
);

describe("orchestration V2 contracts", () => {
  it("preserves trailing spaces in file search result paths on the wire", () => {
    const codec = Schema.toCodecJson(OrchestrationV2FileSearchResult);
    const result = { fileName: "docs/Release notes.md ", line: 3 };
    const encoded = Schema.encodeSync(codec)(result);
    expect(encoded).toEqual(result);
    expect(Schema.decodeSync(codec)(result)).toEqual(result);
  });

  it("preserves trailing spaces in picked repository paths", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchWorkspaceStrategy);
    const decode = Schema.decodeUnknownSync(codec);
    const encode = Schema.encodeSync(codec);
    const strategy = {
      type: "worktree",
      baseRef: "main",
      repositories: [{ path: "/shop/ui " }],
    };

    expect(encode(decode(strategy))).toEqual(strategy);
  });

  it("decodes thread event types from a newer server as skippable items", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const detached = (id: string, sequence: number) => ({
      kind: "event",
      sequence,
      event: {
        id,
        type: "provider-session.detached",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload: { providerSessionId: "provider-session-1", detachedAt: DateTime.formatIso(now) },
      },
    });

    const items = decodeWireItems([
      detached("event-1", 1),
      {
        kind: "event",
        sequence: 2,
        event: {
          id: "event-2",
          type: "run.from-a-future-server",
          threadId: "thread-1",
          occurredAt: DateTime.formatIso(now),
          payload: { runId: "run-1" },
        },
      },
      detached("event-3", 3),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["event", "unknown-event", "event"]);
    expect(items[1]).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "run.from-a-future-server",
    });
    expect(() =>
      decodeWireItems([
        { ...detached("event-4", 4), event: { ...detached("event-4", 4).event, payload: {} } },
      ]),
    ).toThrow();
  });

  it("skips turn item types from a newer server in snapshots and turn-item events", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const decodeHistoryPage = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
    );
    const item = (id: string, type: string, extra: Record<string, unknown>) => ({
      id,
      type,
      threadId: "thread-1",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.formatIso(now),
      ...extra,
    });
    const known = item("item-known", "system_notice", { message: "Hello" });
    const future = item("item-future", "hologram", { beam: "ref-1" });
    const projected = (position: number, turnItem: { readonly id: string }) => ({
      position,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: turnItem.id,
      item: turnItem,
    });
    const projection = {
      thread: {
        createdBy: "user",
        creationSource: "web",
        id: "thread-1",
        projectId: "project-1",
        title: "Thread",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
        forkedFrom: null,
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
        archivedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [future, known],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [projected(0, future), projected(1, known)],
      updatedAt: DateTime.formatIso(now),
    };
    const turnItemEvent = (sequence: number, payload: unknown) => ({
      kind: "event",
      sequence,
      event: {
        id: `event-${sequence}`,
        type: "turn-item.updated",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload,
      },
    });

    const [snapshot, futureEvent, knownEvent] = decodeWireItems([
      { kind: "snapshot", snapshotSequence: 1, projection },
      turnItemEvent(2, future),
      turnItemEvent(3, known),
    ]);

    expect(snapshot).toMatchObject({ kind: "snapshot" });
    if (snapshot?.kind !== "snapshot") throw new Error("expected a snapshot");
    expect(snapshot.projection.turnItems.map((turnItem) => turnItem.id)).toEqual(["item-known"]);
    expect(snapshot.projection.visibleTurnItems.map((row) => row.item.id)).toEqual(["item-known"]);
    // The same snapshot with an ID table: refs resolve before unknown items are skipped.
    const tabled = (turnItem: { readonly id: string }, ref: number) => ({ ...turnItem, id: ref });
    const [tabledSnapshot] = decodeWireItems([
      {
        kind: "snapshot",
        snapshotSequence: 1,
        projection: {
          ...projection,
          turnItems: [tabled(future, 0), tabled(known, 1)],
          visibleTurnItems: [
            { ...projected(0, future), sourceItemId: 0, item: tabled(future, 0) },
            { ...projected(1, known), sourceItemId: 1, item: tabled(known, 1) },
          ],
        },
        ids: ["item-future", "item-known"],
      },
    ]);
    expect(tabledSnapshot).toEqual(snapshot);
    expect(futureEvent).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "turn-item.updated",
    });
    expect(knownEvent).toMatchObject({
      kind: "event",
      event: { type: "turn-item.updated", payload: { id: "item-known", type: "system_notice" } },
    });
    expect(
      decodeHistoryPage({
        snapshotSequence: 1,
        items: [projected(0, future), projected(1, known)],
        nextCursor: null,
        hasMoreHistory: false,
      }).items.map((row) => row.item.id),
    ).toEqual(["item-known"]);

    const broken = item("item-broken", "system_notice", {});
    expect(() => decodeWireItems([turnItemEvent(4, broken)])).toThrow();
    // An unknown row beside a broken one must not make the broken one skippable.
    for (const rows of [
      { turnItems: [broken] },
      { turnItems: [future, broken] },
      { visibleTurnItems: [projected(0, future), projected(1, broken)] },
    ]) {
      expect(() =>
        decodeWireItems([
          { kind: "snapshot", snapshotSequence: 1, projection: { ...projection, ...rows } },
        ]),
      ).toThrow();
    }
  });

  it("validates each known history row once when encoding a page", () => {
    // Row objects are copied by each validation pass; a timestamp instance is passed through.
    let timestampChecks = 0;
    const updatedAt = new Proxy(now, {
      get: (target, key) => {
        if (key === "_tag") timestampChecks++;
        return Reflect.get(target, key, target);
      },
    });
    const threadId = ThreadId.make("thread-1");
    const id = TurnItemId.make("item-1");
    const page = encodeThreadHistoryPage({
      snapshotSequence: 1,
      items: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: id,
          item: {
            id,
            type: "system_notice",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt,
            message: "Hello",
          },
        },
      ],
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(page).toMatchObject({ items: [{ item: { updatedAt: DateTime.formatIso(now) } }] });
    expect(timestampChecks, "redundant history row validations").toBe(1);
  });

  it("keeps shell synchronized completion markers wire-compatible across old and new peers", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const encode = Schema.encodeSync(codec);
    const decode = Schema.decodeUnknownSync(codec);
    const decodeLegacy = Schema.decodeUnknownSync(
      Schema.toCodecJson(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("synchronized") }),
          Schema.Struct({ kind: Schema.Literal("snapshot-required") }),
        ]),
      ),
    );

    // New server -> new client & old client.
    const withSequence = encode({ kind: "synchronized", throughSequence: 10_900 });
    expect(withSequence).toEqual({ kind: "synchronized", throughSequence: 10_900 });
    expect(decode(withSequence)).toEqual({ kind: "synchronized", throughSequence: 10_900 });
    expect(decodeLegacy(withSequence)).toEqual({ kind: "synchronized" });

    // Old server -> new client & old client.
    const bare = encode({ kind: "synchronized" });
    expect(bare).toEqual({ kind: "synchronized" });
    expect(decode(bare)).toEqual({ kind: "synchronized" });
    expect(decodeLegacy(bare)).toEqual({ kind: "synchronized" });

    expect(() => decode({ kind: "synchronized", throughSequence: -1 })).toThrow();
  });

  it("decodes persisted capability snapshots that predate runtimePolicy", () => {
    const legacyCapabilities = {
      sessions: {
        supportsMultipleProviderThreadsPerSession: false,
        supportsModelSwitchInSession: false,
        supportsProviderSwitchingViaHandoff: true,
        supportsRuntimeModeSwitchInSession: false,
        pendingRequestsSurviveRestart: false,
      },
      threads: {
        canCreateEmptyThread: true,
        canReadThreadSnapshot: false,
        canRollbackThread: true,
        canForkThread: false,
        canForkFromTurn: false,
        canForkFromSubagentThread: false,
        exposesNativeThreadId: true,
      },
      turns: {
        exposesNativeTurnId: false,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
        terminalStatusQuality: "strong",
      },
      streaming: {
        streamsAssistantText: true,
        streamsReasoning: true,
        streamsToolOutput: true,
        streamsPlanText: false,
        emitsMessageCompleted: true,
      },
      tools: {
        exposesToolItemIds: true,
        emitsToolStarted: true,
        emitsToolCompleted: true,
        emitsToolOutput: true,
        supportsMcpTools: false,
        supportsDynamicToolCallbacks: false,
      },
      approvals: {
        supportsCommandApproval: true,
        supportsFileReadApproval: true,
        supportsFileChangeApproval: true,
        supportsApplyPatchApproval: false,
        approvalsHaveNativeRequestIds: false,
        approvalCallbacksAreLiveOnly: true,
        approvalsCanOriginateFromSubagents: false,
      },
      planning: {
        emitsPlanUpdated: true,
        emitsTodoList: true,
        emitsProposedPlan: false,
        supportsStructuredQuestions: true,
        planDeltasHaveItemIds: false,
      },
      subagents: {
        supportsSubagents: false,
        exposesSubagentThreadIds: false,
        emitsSubagentLifecycle: false,
        canWaitForSubagents: false,
        canCloseSubagents: false,
        canForkSubagentThread: false,
      },
      context: {
        acceptsSystemContext: false,
        acceptsDeveloperContext: false,
        acceptsSyntheticUserContext: true,
        canGenerateSummaries: true,
        canConsumeHandoffSummaries: true,
        supportsDeltaHandoff: true,
        supportsFullThreadHandoff: true,
        maxRecommendedHandoffChars: null,
      },
      checkpointing: {
        appCanCheckpointFilesystem: true,
        supportsNestedCheckpointScopes: true,
        providerCanRollbackConversation: true,
        providerRollbackReturnsSnapshot: true,
        providerCanReadConversationSnapshot: false,
      },
      identity: {
        nativeThreadIds: "strong",
        nativeTurnIds: "weak",
        nativeItemIds: "weak",
        nativeRequestIds: "weak",
      },
    };

    const decoded = decodeOrchestrationV2ProviderCapabilities(legacyCapabilities);
    expect(decoded.runtimePolicy).toEqual({ enforcement: "client-boundary" });

    const explicit = decodeOrchestrationV2ProviderCapabilities({
      ...legacyCapabilities,
      runtimePolicy: { enforcement: "native" },
    });
    expect(explicit.runtimePolicy).toEqual({ enforcement: "native" });
  });

  it.each(["  indented prompt\n", "\n \t\n"])(
    "preserves workflow prompt and result %j in stored and wire JSON",
    (preview) => {
      const subagent = {
        ...decodeOrchestrationV2Subagent({
          id: "workflow-coordinator",
          threadId: "thread-1",
          runId: "run-1",
          parentNodeId: "node-root-1",
          origin: "provider_native",
          createdBy: "agent",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Run workflow",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
        workflow: {
          phases: [],
          agents: [
            {
              index: 1,
              label: "Member",
              state: "completed" as const,
              model: "claude-opus-5[1m]",
              effort: "xhigh",
              speed: "standard",
              prompt: preview,
              result: preview,
            },
          ],
        },
      };
      const { workflow, ...coordinator } = subagent;
      const incoming = { ...encodeOrchestrationV2SubagentJson(coordinator), workflow };
      for (const codec of [
        OrchestrationV2SubagentJson,
        Schema.toCodecJson(OrchestrationV2Subagent),
      ]) {
        const encode = Schema.encodeSync(codec);
        const decode = Schema.decodeUnknownSync(codec);
        const json: unknown = JSON.parse(JSON.stringify(encode(subagent)));
        expect(json).toMatchObject({
          workflow: { agents: [{ prompt: preview, result: preview }] },
        });
        expect(decode(json).workflow?.agents[0]).toMatchObject({
          prompt: preview,
          result: preview,
          model: "claude-opus-5[1m]",
          effort: "xhigh",
          speed: "standard",
        });
        expect(decode(incoming).workflow?.agents[0]).toMatchObject({
          prompt: preview,
          result: preview,
          model: "claude-opus-5[1m]",
          effort: "xhigh",
          speed: "standard",
        });
      }
    },
  );

  it.each([" leading.ts", "src/trailing.ts "])(
    "decodes the checkpoint file path %j exactly",
    (path) => {
      expect(
        decodeCheckpointFileSummary({ path, kind: "added", additions: 1, deletions: 0 }).path,
      ).toBe(path);
    },
  );

  it("decodes historical provider-thread JSON without pendingBackgroundTasks as empty roster", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: "provider-session-1",
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: {
        driver: "claude",
        nativeId: "native-session-1",
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    });

    expect(providerThread.pendingBackgroundTasks).toEqual([]);
    expect(providerThread.contextUsage).toBeNull();
    expect(providerThread.nativeMetadata).toBeNull();

    const runtimeThread = decodeOrchestrationV2ProviderThread({
      id: "provider-thread-2",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-2",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(runtimeThread.pendingBackgroundTasks).toEqual([]);
    expect(runtimeThread.contextUsage).toBeNull();
    expect(runtimeThread.nativeMetadata).toBeNull();
  });
});

describe("thread families from older or newer servers", () => {
  const family = Schema.toCodecJson(OrchestrationV2ThreadFamily);
  const decode = Schema.decodeUnknownSync(family);
  const delegation: OrchestrationV2SettledDelegation = {
    id: NodeId.make("task"),
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    title: "Task",
    model: null,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };

  it("decodes without finished tasks, and drops only the ones it cannot read", () => {
    expect(decode({ snapshotSequence: 1, threads: [] })).toEqual({
      snapshotSequence: 1,
      threads: [],
    });
    const encoded = Schema.encodeSync(family)({
      snapshotSequence: 1,
      threads: [],
      settledDelegations: [delegation],
    }) as { readonly settledDelegations: ReadonlyArray<object> };
    expect(
      decode({
        ...encoded,
        settledDelegations: [
          { ...encoded.settledDelegations[0], status: "from-the-future" },
          ...encoded.settledDelegations,
        ],
      }).settledDelegations,
    ).toEqual([delegation]);
  });
});

describe("side chat busy refusal", () => {
  // Installed clients match this literal start.
  it("keeps the start older clients match and accepts other endings", () => {
    const start = "A side chat cannot be promoted while";
    expect(SIDE_CHAT_BUSY_REFUSAL.startsWith(start)).toBe(true);
    expect(isSideChatBusyRefusal(SIDE_CHAT_BUSY_REFUSAL)).toBe(true);
    expect(isSideChatBusyRefusal(`${start} a newer server says so.`)).toBe(true);
    expect(isSideChatBusyRefusal("Only a side chat can be promoted.")).toBe(false);
  });
});

describe("thread open stats", () => {
  it("reads a thread whose open stats this build cannot read, without them", () => {
    const shell = {
      id: "thread-test",
      projectId: "project-test",
      title: "Thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: "thread-test", parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    };
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const opens = { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] };
    expect(decode({ ...shell, opens }).opens).toEqual(opens);
    expect(decode({ ...shell, opens: { openedAt: "2026-10-01", score: 1 } }).opens).toBeNull();
  });
});

describe("background work kinds from older or newer servers", () => {
  const storedNotification = (source: unknown) => ({
    id: "notification",
    threadId: "parent",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-09-09T00:00:00.000Z",
    type: "notification",
    outcome: "completed",
    summary: "Background activity updated",
    source,
  });

  it("decodes notification sources stored before specific kinds existed", () => {
    const sourceOf = (source: unknown) => {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      return item.type === "notification" ? item.source : undefined;
    };
    expect(
      sourceOf({ kind: "background_task", nativeRef: { driver: "claude", nativeId: "task-1" } }),
    ).toEqual({ kind: "background_task" });
    expect(sourceOf({ kind: "background_command" })).toEqual({ kind: "command" });
    expect(sourceOf({ kind: "monitor" })).toEqual({ kind: "monitor" });
  });

  it("sends and stores sources that clients from before specific kinds still decode", () => {
    const PreSpecificKindsNotification = Schema.Struct({
      type: Schema.Literal("notification"),
      source: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("delegated_task"), taskIds: Schema.Array(NodeId) }),
        Schema.Struct({
          kind: Schema.Literals(["background_task", "background_command", "monitor"]),
          nativeRef: Schema.optional(Schema.Unknown),
        }),
      ]),
      outcome: Schema.Literals(["completed", "failed", "cancelled", "updated", "unknown"]),
      summary: Schema.String,
      detail: Schema.optional(Schema.String),
    });
    const decodePreSpecificKinds = Schema.decodeUnknownSync(PreSpecificKindsNotification);
    const sendOverWire = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2TurnItem));
    const cases = [
      [{ kind: "subagent", childThreadId: "child" }, { kind: "background_task" }],
      [{ kind: "subagent" }, { kind: "background_task" }],
      [{ kind: "command" }, { kind: "background_command" }],
      [{ kind: "command", commandCount: 1 }, { kind: "background_command" }],
      [{ kind: "monitor" }, { kind: "monitor" }],
      [{ kind: "background_task" }, { kind: "background_task" }],
      [
        { kind: "delegated_task", taskIds: ["task-1"], childThreadId: "child" },
        { kind: "delegated_task", taskIds: ["task-1"] },
      ],
    ] as const;
    for (const [source, preSpecificKindsSource] of cases) {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      for (const encoded of [encodeOrchestrationV2TurnItemJson(item), sendOverWire(item)]) {
        expect(decodePreSpecificKinds(encoded).source).toEqual(preSpecificKindsSource);
        expect(decodeOrchestrationV2TurnItemJson(encoded)).toEqual(item);
      }
      expect(item).toMatchObject({ source });
    }
  });

  it("decodes a notification source kind from a newer server as generic background work", () => {
    const item = decodeOrchestrationV2TurnItemJson(
      storedNotification({ kind: "workflow", workflowId: "wf-1" }),
    );
    expect(item).toMatchObject({ type: "notification", source: { kind: "background_task" } });
  });

  it("decodes rosters stored before kinds existed, and kinds from a newer server, as generic tasks", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
      pendingBackgroundTasks: [
        { taskId: "bg-1", description: "Background sleep", taskType: "local_bash" },
        { taskId: "bg-2" },
        {
          taskId: "bg-3",
          description: "Nightly",
          kind: "workflow",
          runId: "run-1",
          schedule: "0 3 * * *",
        },
        { taskId: "bg-4", description: "npm test", kind: "command" },
        { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
        { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
      ],
    });
    expect(providerThread.pendingBackgroundTasks).toEqual([
      { taskId: "bg-1", description: "Background sleep", kind: "background_task" },
      { taskId: "bg-2", kind: "background_task" },
      { taskId: "bg-3", description: "Nightly", kind: "background_task", runId: "run-1" },
      { taskId: "bg-4", description: "npm test", kind: "command" },
      { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
      { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
    ]);
    const encoded = encodeOrchestrationV2ProviderThreadJson(providerThread).pendingBackgroundTasks;
    expect(encoded).toEqual(providerThread.pendingBackgroundTasks);
    const decodePreKindsRoster = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          taskId: TrimmedNonEmptyString,
          description: Schema.optional(TrimmedNonEmptyString),
          taskType: Schema.optional(TrimmedNonEmptyString),
        }),
      ),
    );
    expect(decodePreKindsRoster(encoded).map((task) => task.taskId)).toEqual([
      "bg-1",
      "bg-2",
      "bg-3",
      "bg-4",
      "bg-5",
      "bg-6",
    ]);
    expect(() =>
      decodeOrchestrationV2ProviderThreadJson({
        ...encodeOrchestrationV2ProviderThreadJson(providerThread),
        pendingBackgroundTasks: [{ taskId: "", kind: "command" }],
      }),
    ).toThrow();
  });
});

describe("latestProviderTurnForAttempt", () => {
  it("returns the attempt's highest-ordinal turn, as a Codex goal run spans several", () => {
    const turns = [
      { id: "first", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 3 },
      { id: "other", runAttemptId: RunAttemptId.make("other-attempt"), ordinal: 9 },
      { id: "last", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 5 },
      { id: "subagent", runAttemptId: null, ordinal: 7 },
    ];
    expect(latestProviderTurnForAttempt(turns, RunAttemptId.make("goal-attempt"))?.id).toBe("last");
    expect(latestProviderTurnForAttempt(turns, null)).toBeUndefined();
  });
});

describe("repositoryRewindCheckpoint", () => {
  const run = RunId.make("run");
  // Runs 2 and 6 changed the repository; a rewind to run 3 already discarded what run 5 recorded.
  // Run 11's snapshot failed, run 12 left the repository alone, run 13 changed it.
  const checkpoints = [
    { ordinalWithinScope: 1, runId: null, status: "ready" },
    { ordinalWithinScope: 2, runId: run, status: "ready" },
    { ordinalWithinScope: 4, runId: null, status: "stale" },
    { ordinalWithinScope: 5, runId: run, status: "stale" },
    { ordinalWithinScope: 5, runId: null, status: "ready" },
    { ordinalWithinScope: 6, runId: run, status: "ready" },
    { ordinalWithinScope: 8, runId: null, status: "missing" },
    { ordinalWithinScope: 9, runId: run, status: "ready" },
    { ordinalWithinScope: 10, runId: null, status: "missing" },
    { ordinalWithinScope: 11, runId: run, status: "error" },
    { ordinalWithinScope: 12, runId: null, status: "ready" },
    { ordinalWithinScope: 13, runId: run, status: "ready" },
  ] as const;

  it.each([
    { target: 0, restores: 1, why: "the baseline before the first change" },
    { target: 2, restores: 2, why: "the target run's own checkpoint" },
    { target: 3, restores: 5, why: "the baseline before the next change, past stale records" },
    { target: 6, restores: 6, why: "the target run's own checkpoint" },
    { target: 7, restores: null, why: "nothing: the state before run 9 was never snapshotted" },
    { target: 10, restores: null, why: "nothing: run 11's failed snapshot hides what it changed" },
    {
      target: 11,
      restores: 12,
      why: "the baseline before the next change, its own snapshot failed",
    },
    { target: 14, restores: null, why: "nothing: no later run changed the repository" },
  ])("a rewind to run $target restores $why", ({ target, restores }) => {
    expect(repositoryRewindCheckpoint(checkpoints, target)?.ordinalWithinScope ?? null).toBe(
      restores,
    );
  });
});

describe("withMessageSenderNote", () => {
  const thread = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("t"),
  } as const;
  it.each([
    [
      thread,
      "Hi",
      '[App message: the agent in T3 thread "t" sent this message, not the user.]\n\nHi',
    ],
    [thread, "", '[App message: the agent in T3 thread "t" sent this message, not the user.]'],
    [thread, " /git/review staged", " /git/review staged"],
    [thread, "$deploy ship it", "$deploy ship it"],
    [
      thread,
      "$25 left",
      '[App message: the agent in T3 thread "t" sent this message, not the user.]\n\n$25 left',
    ],
    [
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("e"),
          threadId: ThreadId.make("r"),
          title: "x",
        },
      },
      "Hi",
      '[App message: the agent in T3 thread "r" on linked environment "e" sent this message, not the user.]\n\nHi',
    ],
    [
      { createdBy: "user", creationSource: "web", scheduledTaskId: ScheduledTaskId.make("s") },
      "Hi",
      '[App message: scheduled task "s" sent this prompt, not the user typing in this chat.]\n\nHi',
    ],
    [
      { createdBy: "agent", creationSource: "mcp" },
      "Hi",
      "[App message: this message came through the app's tools, not from the user typing in this chat.]\n\nHi",
    ],
    [{ createdBy: "user", creationSource: "web" }, "Hi", "Hi"],
    [{ createdBy: "agent", creationSource: "server" }, "Hi", "Hi"],
  ] as const)("labels %j's message %j for the provider", (message, text, expected) => {
    expect(withMessageSenderNote(message, text)).toBe(expected);
  });
});

describe("linked message sender compatibility", () => {
  const linkedSender = { environmentId: "laptop", threadId: "parent", title: "Parent" };
  const initialMessage = { messageId: "message", text: "Review the change.", attachments: [] };

  it("decodes thread creation commands with or without a linked sender", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2Command);
    const command = {
      type: "thread.create",
      createdBy: "user",
      creationSource: "mobile",
      commandId: "command",
      threadId: "child",
      projectId: "project",
      title: "Review",
      modelSelection: { instanceId: "codex", model: "model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    };
    expect(decode({ ...command, initialMessage })).toMatchObject({ initialMessage });
    expect(
      decode({
        ...command,
        createdBy: "agent",
        creationSource: "mcp",
        initialMessage: { ...initialMessage, linkedSender },
      }),
    ).toMatchObject({ initialMessage: { ...initialMessage, linkedSender } });
  });

  it("lets a pre-sender client decode an attributed message", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2ConversationMessageJson);
    const decodeLegacy = Schema.decodeUnknownSync(
      OrchestrationV2ConversationMessageJson.mapFields(Struct.omit(["linkedSender"])),
    );
    const message = {
      id: initialMessage.messageId,
      text: initialMessage.text,
      attachments: initialMessage.attachments,
      threadId: "child",
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "agent",
      creationSource: "mcp",
      streaming: false,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    };
    const attributed = { ...message, linkedSender };
    expect(decode(attributed).linkedSender).toEqual(linkedSender);
    expect(decodeLegacy(attributed)).toEqual(decode(message));
  });
});

describe("user input answers with typed text", () => {
  const respond = {
    type: "runtime-request.respond",
    commandId: "command-1",
    threadId: "thread-1",
    requestId: "request-1",
    answers: { scope: "prod" },
  };
  const decode = Schema.decodeUnknownSync(OrchestrationV2Command);

  it("reads a command from a client that does not send freeformAnswers", () => {
    expect(decode(respond)).toMatchObject({ answers: { scope: "prod" } });
    expect(decode({ ...respond, freeformAnswers: { scope: ["prod"] } })).toMatchObject({
      freeformAnswers: { scope: ["prod"] },
    });
  });

  it("marks entries typed, chosen, or unknown when the client sent nothing", () => {
    const answers = { checks: ["a", "b", "a"], scope: "prod" };
    expect(userInputAnswerEntries(answers, { checks: ["a"] }, "checks")).toEqual([
      { value: "a", typed: false },
      { value: "b", typed: false },
      { value: "a", typed: true },
    ]);
    expect(userInputAnswerEntries(answers, {}, "scope")).toEqual([{ value: "prod", typed: false }]);
    expect(userInputAnswerEntries(answers, undefined, "scope")).toEqual([
      { value: "prod", typed: undefined },
    ]);
    expect(userInputAnswerEntries(answers, {}, "missing")).toEqual([]);
  });
});

describe("checkpoint scope and turn diff repository paths", () => {
  const decodeScopeJson = Schema.decodeUnknownSync(OrchestrationV2CheckpointScopeJson);
  const decodeRepoDiff = Schema.decodeUnknownSync(ThreadTurnRepositoryDiff);
  const scope = {
    id: "scope-1",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: "node-1",
    parentScopeId: null,
    providerThreadId: null,
    kind: "manual",
    ordinalWithinParent: 1,
    advancesAppRunCount: false,
    createdAt: DateTime.formatIso(now),
  };
  const repoDiff = { name: "repo", relativePath: "repo ", diff: "" };

  it("keeps edge whitespace in paths", () => {
    const paths = { cwd: " /tmp/repo ", repositoryPath: " /tmp/repo " };
    expect(decodeScopeJson({ ...scope, ...paths })).toMatchObject(paths);
    expect(decodeRepoDiff({ ...repoDiff, repositoryPath: "/tmp/repo " }).repositoryPath).toBe(
      "/tmp/repo ",
    );
  });

  it("rejects blank paths", () => {
    expect(() => decodeScopeJson({ ...scope, cwd: " ", repositoryPath: "/tmp/repo" })).toThrow();
    expect(() => decodeScopeJson({ ...scope, cwd: "/tmp/repo", repositoryPath: "\t" })).toThrow();
    expect(() => decodeRepoDiff({ ...repoDiff, repositoryPath: " " })).toThrow();
  });
});

describe("run replySuggestions wire compatibility", () => {
  const decode = Schema.decodeUnknownSync(OrchestrationV2RunJson);
  const decodeLegacy = Schema.decodeUnknownSync(
    OrchestrationV2RunJson.mapFields(Struct.omit(["replySuggestions"])),
  );
  const baseRun = {
    id: "run-1",
    threadId: "thread-1",
    ordinal: 1,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    providerThreadId: null,
    userMessageId: "message-1",
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: "2026-04-20T00:00:00.000Z",
    startedAt: "2026-04-20T00:00:01.000Z",
    completedAt: "2026-04-20T00:00:05.000Z",
    checkpointId: null,
    contextHandoffId: null,
  };
  const replySuggestions = {
    replies: ["OK", "Wait"],
    updatedAt: "2026-04-20T00:00:04.000Z",
  };

  it("decodes an older run without replySuggestions", () => {
    expect(decode(baseRun).replySuggestions).toBeUndefined();
  });

  it("lets a legacy client or mobile app decode a run carrying replySuggestions", () => {
    const withSuggestions = { ...baseRun, replySuggestions };
    expect(decode(withSuggestions).replySuggestions).toEqual(replySuggestions);
    expect(decodeLegacy(withSuggestions)).toEqual(decode(baseRun));
  });

  it("decodes message.dispatch with and without optional replySuggestion metadata", () => {
    const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
    const baseCommand = {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: "cmd-1",
      threadId: "thread-1",
      messageId: "message-1",
      text: "OK",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    };
    expect(decodeCommand(baseCommand)).toMatchObject({
      type: "message.dispatch",
      text: "OK",
    });
    const withReplySuggestion = decodeCommand({
      ...baseCommand,
      replySuggestion: { sourceRunId: "run-1", reply: "OK" },
    });
    expect(withReplySuggestion.type).toBe("message.dispatch");
    if (withReplySuggestion.type === "message.dispatch") {
      expect(withReplySuggestion.replySuggestion).toEqual({
        sourceRunId: RunId.make("run-1"),
        reply: "OK",
      });
    }
  });
});
