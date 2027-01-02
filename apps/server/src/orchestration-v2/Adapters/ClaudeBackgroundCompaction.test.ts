// @effect-diagnostics nodeBuiltinImport:off -- the fixtures build transcript paths
import * as NodePath from "node:path";

import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as PortScanner from "../../preview/PortScanner.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  claudeCompactionCutPoint,
  claudePreparedCompactionTail,
  CLAUDE_COMPACTION_TITLE,
  isUnusedClaudeCompaction,
  readClaudeTranscriptText,
} from "./claudePreparedCompaction.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const encodeJsonString = (value: unknown) => JSON.stringify(value);
const layerAdapterTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);

const frame = (value: Record<string, unknown>) => value as unknown as SDKMessage;
const F = {
  result: (o: { readonly uuid: string; readonly sessionId: string; readonly result: string }) =>
    frame({
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: false,
      num_turns: 1,
      result: o.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: {},
      permission_denials: [],
      uuid: o.uuid,
      session_id: o.sessionId,
      terminal_reason: "completed",
    }),
  compactBoundary: (
    metadata: Record<string, unknown>,
    o: { readonly uuid: string; readonly sessionId: string },
  ) =>
    frame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: metadata,
      uuid: o.uuid,
      session_id: o.sessionId,
    }),
  taskNotification: (o: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly status: "completed" | "failed" | "stopped";
    readonly sessionId: string;
  }) =>
    frame({
      type: "system",
      subtype: "task_notification",
      task_id: o.taskId,
      tool_use_id: o.toolUseId,
      status: o.status,
      output_file: `/tmp/${o.taskId}.output`,
      summary: "Task completed",
      uuid: "dddddddd-0000-4000-8000-000000000001",
      session_id: o.sessionId,
    }),
};

interface FakeController {
  readonly emitAll: (
    messages: ReadonlyArray<SDKMessage>,
    processIndex: number,
  ) => Effect.Effect<void>;
  readonly endProcess: (processIndex: number) => Effect.Effect<void>;
}

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

/** Only what these tests need: scripted queries by process, and turns that settle on a result. */
const makeClaudeHarness = Effect.fn("ClaudeBackgroundCompaction.test.makeHarness")(
  function* (options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly backgroundCompaction: boolean;
    readonly settings?: ClaudeSettings;
    readonly runtimePolicy?: { readonly cwd: string };
    readonly query: {
      readonly sessionId: string;
      readonly onForkSession: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["forkSession"];
      readonly onOpen: (
        input: ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput,
        controller: FakeController,
        processIndex: number,
      ) => Effect.Effect<void>;
      readonly onClose?: (controller: FakeController, processIndex: number) => Effect.Effect<void>;
      readonly hasListeningServer?: Effect.Effect<boolean>;
      readonly autoCompactThreshold?: Effect.Effect<number | undefined>;
    };
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const opened: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
    const offers: Array<SDKUserMessage> = [];
    let closes = 0;
    const processes: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
    const controller: FakeController = {
      emitAll: (messages, index) => Queue.offerAll(processes[index]!, messages),
      endProcess: (index) => Queue.end(processes[index]!),
    };
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
      environment: options.environment,
      attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" }),
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(options.query.sessionId),
        open: (input) =>
          Effect.gen(function* () {
            const index = opened.push(input) - 1;
            const messages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
            processes.push(messages);
            yield* options.query.onOpen(input, controller, index);
            return {
              messages: Stream.fromQueue(messages),
              offer: (message) => Effect.sync(() => void offers.push(message)),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die("unexpected MCP resource read"),
              callMcpTool: () => Effect.die("unexpected MCP tool call"),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: Effect.succeed([]),
              stopTask: () => Effect.void,
              interrupt: Effect.void,
              ...(options.query.hasListeningServer === undefined
                ? {}
                : { hasListeningServer: options.query.hasListeningServer }),
              ...(options.query.autoCompactThreshold === undefined
                ? {}
                : { autoCompactThreshold: options.query.autoCompactThreshold }),
              close: Effect.sync(() => void closes++).pipe(
                Effect.andThen(options.query.onClose?.(controller, index) ?? Effect.void),
                Effect.andThen(Queue.end(messages)),
              ),
            } satisfies ClaudeAdapterV2.ClaudeAgentSdkQuerySession;
          }),
        forkSession: options.query.onForkSession,
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    const threadId = ThreadId.make("thread-claude-test");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
      ...options.runtimePolicy,
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
      backgroundCompaction: Effect.succeed(options.backgroundCompaction),
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
    });
    const terminals = yield* Queue.unbounded<number>();
    const modelChanges = yield* Queue.unbounded<unknown>();
    let settled = 0;
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        event.type === "turn.terminal"
          ? Queue.offer(terminals, ++settled)
          : event.type === "thread_model_selection.updated"
            ? Queue.offer(modelChanges, event.modelChange)
            : Effect.void,
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    let ordinal = 0;
    const startTurn = Effect.fn("startTurn")(function* (
      text: string,
      turn: {
        readonly providerThread?: OrchestrationV2ProviderThread;
        readonly modelSelection?: ModelSelection;
      } = {},
    ) {
      const attemptId = RunAttemptId.make(`attempt-${threadId}-${++ordinal}`);
      yield* runtime.startTurn({
        appThread: makeClaudeTestAppThread({
          threadId,
          providerThread: turn.providerThread ?? providerThread,
          now: yield* DateTime.now,
        }),
        threadId,
        runId: RunId.make(`run-${attemptId}`),
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread: turn.providerThread ?? providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: [],
        },
        modelSelection: turn.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
    });
    return {
      runtime,
      providerThread,
      startTurn,
      nextModelChange: Queue.take(modelChanges),
      awaitTerminal: (count: number) =>
        Queue.take(terminals).pipe(Effect.repeat({ until: (seen) => seen >= count })),
      claude: {
        emitTo: (index: number, message: SDKMessage) => controller.emitAll([message], index),
        openedInputs: () => opened,
        offers: () => offers,
        closeCount: () => closes,
      },
    };
  },
);

describe("ClaudeAdapterV2 background compaction", () => {
  it("only accepts enqueues accounted for by the copy's own /compact or task notification", () => {
    const notification =
      "<task-notification>\n<task-id>bg</task-id>\n<status>stopped</status>\n</task-notification>";
    const enqueue = (content: string) => ({
      type: "queue-operation",
      operation: "enqueue",
      content,
    });
    const system = {
      type: "user",
      uuid: "n1",
      parentUuid: "c1",
      isSidechain: false,
      origin: { kind: "task-notification" },
      promptSource: "system",
      queueTranscriptOnly: true,
      message: { role: "user", content: notification },
    };
    const copy = (...rows: ReadonlyArray<object>) =>
      [
        { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
        { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
        ...rows,
      ]
        .map((row) => encodeJsonString(row))
        .join("\n");
    const isUnused = (text: string, interruptedCut?: string) =>
      isUnusedClaudeCompaction(readClaudeTranscriptText(text).entries, interruptedCut);
    const unlabelled = { type: "queue-operation", operation: "enqueue", sessionId: "copy" };
    const command = {
      type: "user",
      sessionId: "copy",
      rowSource: "local",
      message: { role: "user", content: "<command-name>/compact</command-name>\n" },
    };
    assert.isTrue(isUnused(copy(unlabelled, command)));
    assert.isTrue(isUnused(copy(unlabelled, command), "s1"));
    assert.isFalse(isUnused(copy(unlabelled), "s1"));
    assert.isFalse(isUnused(copy(unlabelled, { ...command, forkedFrom: {} })));
    assert.isFalse(isUnused(copy(unlabelled, { ...command, sessionId: "other" })));
    assert.isFalse(isUnused(copy(unlabelled, command, unlabelled), "s1"));
    assert.isFalse(isUnused(copy(enqueue("/compact"), command, unlabelled)));

    const notified = copy(enqueue(notification), enqueue("/compact"), system);
    assert.isTrue(isUnused(notified, "s1"));
    // Applying the copy still refuses it; only cleanup accepts the notification.
    assert.isFalse(isUnused(notified));
    const prompt = `${notification}\nWhat causes this message?`;
    assert.isFalse(isUnused(copy(enqueue(prompt), enqueue("/compact")), "s1"));
    assert.isFalse(
      isUnused(
        copy(enqueue(notification), enqueue("/compact"), system, enqueue(notification)),
        "s1",
      ),
    );
    // A notification copied from the source does not account for a new enqueue in the copy.
    const inherited = { ...system, uuid: "n0", forkedFrom: { messageUuid: "s0" } };
    assert.isFalse(isUnused(copy(inherited, enqueue(notification), enqueue("/compact")), "s1"));
  });

  it("discards a failed copy that only holds Claude's notice that it is a copy", () => {
    // Recorded from Claude Code 2.1.355: this notice has isMeta and no promptSource.
    const notice =
      "<task-notification>\n<task-id>bg</task-id>\n<note>This conversation is a copy. This background work belongs to the original conversation, and its result goes there. Don't wait for it here.</note>\n</task-notification>";
    const rows = [
      { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
      { type: "queue-operation", operation: "enqueue", sessionId: "copy", content: notice },
      { type: "queue-operation", operation: "dequeue", sessionId: "copy" },
      {
        type: "user",
        uuid: "n1",
        parentUuid: "c1",
        isSidechain: false,
        sessionId: "copy",
        isMeta: true,
        origin: { kind: "task-notification" },
        queueTranscriptOnly: true,
        rowSource: "harness",
        message: { role: "user", content: notice },
      },
      { type: "queue-operation", operation: "enqueue", sessionId: "copy", content: "/compact" },
      { type: "queue-operation", operation: "dequeue", sessionId: "copy" },
    ];
    const copy = rows.map((row) => encodeJsonString(row)).join("\n");
    assert.isTrue(isUnusedClaudeCompaction(readClaudeTranscriptText(copy).entries, "s1"));
  });

  it("accepts SessionStart hook results and copy notices after the synthetic stop", () => {
    const copied = [
      { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
      {
        type: "assistant",
        uuid: "stop",
        parentUuid: "c1",
        message: {
          model: "<synthetic>",
          stop_reason: "stop_sequence",
          content: [{ type: "text", text: "No response requested." }],
        },
      },
    ];
    const hook = {
      type: "attachment",
      uuid: "hook",
      parentUuid: "stop",
      attachment: { type: "hook_success", hookEvent: "SessionStart" },
    };
    const notice = (parentUuid: string) => ({
      type: "user",
      uuid: "notice",
      parentUuid,
      isMeta: true,
      origin: { kind: "task-notification" },
      queueTranscriptOnly: true,
      message: {
        role: "user",
        content: "<task-notification>This conversation is a copy.</task-notification>",
      },
    });
    const boundary = (logicalParentUuid: string) => ({
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary",
      parentUuid: null,
      logicalParentUuid,
    });
    const prompt = {
      type: "user",
      uuid: "prompt",
      parentUuid: "hook",
      message: { role: "user", content: "hi" },
    };

    assert.isTrue(isUnusedClaudeCompaction([...copied, notice("stop")], "s1"));
    assert.isTrue(isUnusedClaudeCompaction([...copied, hook, notice("hook")], "s1"));
    assert.isTrue(isUnusedClaudeCompaction([...copied, hook, boundary("hook")]));
    // Applying still refuses a notification, and cleanup never deletes someone's prompt.
    assert.isFalse(isUnusedClaudeCompaction([...copied, notice("stop"), boundary("notice")]));
    assert.isFalse(isUnusedClaudeCompaction([...copied, hook, prompt], "s1"));
  });

  it("cuts compaction only where every tool call has its result and copies a self-contained tail", () => {
    const sessionId = "44444444-4444-4444-8444-444444444444";
    const copySessionId = "55555555-5555-4555-8555-555555555555";
    const line = (
      uuid: string,
      parentUuid: string | null,
      type: "user" | "assistant",
      content: unknown,
      stopReason?: string,
    ) =>
      encodeJsonString({
        type,
        uuid,
        parentUuid,
        sessionId,
        isSidechain: false,
        message:
          type === "user"
            ? { role: "user", content }
            : { role: "assistant", content, stop_reason: stopReason ?? null },
      });
    const use = (id: string) => ({ type: "tool_use", id, name: "Bash", input: {} });
    const res = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "ok" });
    const parallel = [
      line("u0", null, "user", "Hi"),
      line("a0", "u0", "assistant", [{ type: "text", text: "Hello" }], "end_turn"),
      line("u1", "a0", "user", "Run both"),
      line("a1", "u1", "assistant", [use("tool-a"), use("tool-b")], "tool_use"),
      line("r1", "a1", "user", [res("tool-a")]),
    ];
    const finished = [
      ...parallel,
      line("r2", "r1", "user", [res("tool-b")]),
      line("a2", "r2", "assistant", [{ type: "text", text: "Both ran" }], "end_turn"),
    ];
    const cutOf = (text: string) =>
      claudeCompactionCutPoint(readClaudeTranscriptText(text, { live: true }).entries);
    assert.equal(cutOf(parallel.join("\n")), "a0");
    assert.equal(cutOf(finished.join("\n")), "a2");

    const copyAt = (cutPoint: string) => [
      { type: "user", uuid: "c0", parentUuid: null, sessionId: copySessionId },
      {
        type: "assistant",
        uuid: "c1",
        parentUuid: "c0",
        sessionId: copySessionId,
        forkedFrom: { sessionId, messageUuid: cutPoint },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "c2",
        parentUuid: null,
        sessionId: copySessionId,
      },
      {
        type: "user",
        uuid: "c3",
        parentUuid: "c2",
        isCompactSummary: true,
        sessionId: copySessionId,
      },
    ];
    let next = 0;
    const tail = (source: ReadonlyArray<string>, cutPoint: string, settledCursor?: string) =>
      claudePreparedCompactionTail({
        settledCursor,
        source: readClaudeTranscriptText(source.join("\n"), { keepAfter: cutPoint }).entries,
        copy: copyAt(cutPoint),
        sourceSessionId: sessionId,
        copySessionId,
        cutPoint,
      })?.lines(() => `n${next++}`);
    assert.lengthOf(tail(finished, "a0") ?? [], 5);
    const answer = JSON.parse(finished.at(-1)!);
    const usage = {
      input_tokens: 2,
      cache_creation_input_tokens: 900,
      cache_read_input_tokens: 714_000,
      output_tokens: 400,
      service_tier: "standard",
    };
    const nearlyFull = encodeJsonString({ ...answer, message: { ...answer.message, usage } });
    const copiedAnswer = tail([...finished.slice(0, -1), nearlyFull], "a0")?.at(-1);
    assert.deepEqual(JSON.parse(copiedAnswer!).message, {
      ...answer.message,
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
        service_tier: "standard",
      },
    });
    assert.isUndefined(tail(finished.slice(0, 2), "a0", "a2"));
    const steers = ["first", "second"].map((prompt) =>
      encodeJsonString({
        type: "attachment",
        uuid: prompt,
        parentUuid: "a2",
        sessionId,
        attachment: { type: "queued_command", prompt },
      }),
    );
    assert.isUndefined(tail([...finished, ...steers], "a0"));
    assert.isUndefined(tail([...finished, '{"type":"user"'], "a0"));
    assert.isUndefined(tail(finished, "r1"));
    assert.isUndefined(tail(parallel, "a0"));

    const withId = (raw: string, id: string) => {
      const entry = JSON.parse(raw);
      return encodeJsonString({ ...entry, message: { ...entry.message, id } });
    };
    const branched = [
      ...parallel.slice(0, 3),
      withId(line("b1", "u1", "assistant", [use("tool-c")], "tool_use"), "msg-b"),
      withId(line("b2", "b1", "assistant", [use("tool-d")], "tool_use"), "msg-b"),
      withId(line("b3", "b2", "assistant", [use("tool-e")], "tool_use"), "msg-b"),
      line("rd", "b2", "user", [res("tool-d")]),
      line("re", "b3", "user", [res("tool-e")]),
      line("rc", "b1", "user", [res("tool-c")]),
      line("a3", "rc", "assistant", [{ type: "text", text: "All ran" }], "end_turn"),
    ];
    const copied = (source: ReadonlyArray<string>) =>
      (tail(source, "a0") ?? []).map((entry) => JSON.parse(entry).forkedFrom.messageUuid);
    assert.deepEqual(copied(branched), ["u1", "b1", "b2", "b3", "rd", "re", "rc", "a3"]);
    const [rd, re, rc] = branched.slice(6, 9);
    assert.equal(cutOf([...branched.slice(0, 6), rc!].join("\n")), "a0");
    assert.equal(cutOf([...branched.slice(0, 6), rc!, rd!, re!].join("\n")), "a0");
    assert.equal(cutOf(branched.join("\n")), "a3");
    assert.deepEqual(
      copied([
        ...parallel.slice(0, 3),
        withId(line("s1", "u1", "assistant", [use("tool-s")], "tool_use"), "msg-s"),
        line("stale", "u1", "user", [res("tool-s")]),
        line("rs", "s1", "user", [res("tool-s")]),
        line("a4", "rs", "assistant", [{ type: "text", text: "Done" }], "end_turn"),
      ]),
      ["u1", "s1", "rs", "a4"],
    );
    const sibling = withId(line("x2", "x1", "assistant", [use("tool-x")], "tool_use"), "msg-x");
    assert.deepEqual(
      copied([
        ...parallel.slice(0, 3),
        withId(line("x1", "u1", "assistant", [use("tool-w")], "tool_use"), "msg-x"),
        sibling,
        sibling,
        line("rx", "x2", "user", [res("tool-x")]),
        line("rw", "x1", "user", [res("tool-w")]),
        line("a5", "rw", "assistant", [{ type: "text", text: "Done" }], "end_turn"),
      ]),
      ["u1", "x1", "x2", "rx", "rw", "a5"],
    );
  });

  it.effect(
    "lets native compaction finish first, prepares an idle fork and preserves post-cut work and rollback",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-bg-cmp-",
        });
        const sourceSessionId = "22222222-2222-4222-8222-222222222222";
        const projectDir = NodePath.join(configDir, "projects", "-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
        const uuid = (index: number) =>
          `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, "0")}`;
        const entry = (
          index: number,
          type: "user" | "assistant",
          content: unknown,
          stopReason?: string,
          toolUseResult?: object,
        ) =>
          encodeJsonString({
            type,
            toolUseResult,
            uuid: uuid(index),
            parentUuid: index === 1 ? null : uuid(index - 1),
            sessionId: sourceSessionId,
            cwd: "/workspace",
            isSidechain: false,
            timestamp: "2026-12-10T00:00:00.000Z",
            message:
              type === "user"
                ? { role: "user", content }
                : { role: "assistant", content, stop_reason: stopReason ?? null },
          });
        const toolUse = (id: string) => [{ type: "tool_use", id, name: "Bash", input: {} }];
        const toolResult = (id: string, text: string) => [
          { type: "tool_result", tool_use_id: id, content: text },
        ];
        const pdfBlock = {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: Buffer.from(
              "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
            ).toString("base64"),
          },
        };
        const beforeCut = [
          entry(1, "user", [pdfBlock, { type: "text", text: "Run the steps" }]),
          entry(2, "assistant", toolUse("tool-1"), "tool_use"),
          entry(3, "user", toolResult("tool-1", "step one done"), undefined, {
            backgroundTaskId: "job-1",
            stdout: "step one done",
          }),
          entry(4, "assistant", toolUse("tool-2"), "tool_use"),
        ];
        const afterCut = [
          entry(5, "user", [...toolResult("tool-2", "TAIL-FACT"), pdfBlock]),
          entry(6, "assistant", [{ type: "text", text: "done" }], "end_turn"),
          encodeJsonString({
            type: "attachment",
            uuid: uuid(9),
            parentUuid: uuid(6),
            sessionId: sourceSessionId,
            attachment: { type: "queued_command", prompt: [pdfBlock] },
          }),
        ];
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut[0]}\n`);

        const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
          Effect.provide(
            ClaudeAdapterV2.layerQueryRunner.pipe(
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(
                  ProviderEventLoggers.ProviderEventLoggers,
                  ProviderEventLoggers.NoOpProviderEventLoggers,
                ),
              ),
            ),
          ),
        );
        yield* fileSystem.writeFileString(
          NodePath.join(configDir, "settings.json"),
          '{"precomputeCompactionEnabled":false}',
        );
        let serverListening = false;
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          backgroundCompaction: true,
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            launchArgs: `--settings '{"precomputeCompactionEnabled":true}'`,
          },
          query: {
            sessionId: sourceSessionId,
            hasListeningServer: Effect.sync(() => serverListening),
            onForkSession: realRunner.forkSession,
            onOpen: (input, ctrl, processIndex) =>
              Effect.gen(function* () {
                const copyId = input.options.resume;
                if (copyId === undefined) return;
                const copyPath = NodePath.join(projectDir, `${copyId}.jsonl`);
                const copied = (yield* fileSystem.readFileString(copyPath)).trim().split("\n");
                const rows = copied.map((line) => JSON.parse(line));
                const head = rows.findLast((row) => row.forkedFrom)?.uuid;
                const result = rows.find((row) => row.forkedFrom?.messageUuid === uuid(3));
                assert.deepEqual(result.toolUseResult, { stdout: "step one done" });
                assert.deepEqual(result.message.content, toolResult("tool-1", "step one done"));
                yield* fileSystem.writeFileString(
                  copyPath,
                  `${[
                    {
                      type: "assistant",
                      uuid: uuid(99),
                      parentUuid: head,
                      sessionId: copyId,
                      message: {
                        model: "<synthetic>",
                        stop_reason: "stop_sequence",
                        content: [{ type: "text", text: "No response requested." }],
                      },
                    },
                    { type: "last-prompt", leafUuid: uuid(99), sessionId: copyId },
                    {
                      type: "system",
                      subtype: "compact_boundary",
                      uuid: uuid(100),
                      parentUuid: null,
                      logicalParentUuid: uuid(99),
                      compactMetadata: {
                        preservedMessages: { uuids: [JSON.parse(copied[0]!).uuid] },
                      },
                      sessionId: copyId,
                    },
                    {
                      type: "user",
                      uuid: uuid(101),
                      parentUuid: uuid(100),
                      isCompactSummary: true,
                      sessionId: copyId,
                      message: { role: "user", content: "Summary: step one done." },
                    },
                    { type: "last-prompt", leafUuid: uuid(101), sessionId: copyId },
                  ]
                    .map((entry) => encodeJsonString(entry))
                    .join("\n")}\n`,
                  { flag: "a" },
                );
                yield* ctrl.emitAll(
                  [
                    F.compactBoundary(
                      { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                      { uuid: uuid(100), sessionId: copyId },
                    ),
                    F.result({ uuid: uuid(102), sessionId: copyId, result: "" }),
                  ],
                  processIndex,
                );
                yield* ctrl.endProcess(processIndex);
              }).pipe(Effect.orDie),
            onClose: (_ctrl, processIndex) =>
              processIndex === 0
                ? fileSystem
                    .writeFileString(sourcePath, `${[...beforeCut, ...afterCut].join("\n")}\n`)
                    .pipe(Effect.orDie)
                : Effect.void,
          },
        });
        yield* h.startTurn("Run the steps");

        const prepare = h.runtime.prepareCompaction!({
          providerThread: h.providerThread,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        });
        // A valid tool result is already available, but a native cut must not pay for a fork.
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut.join("\n")}\n`);
        const native = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* h.claude.emitTo(
          0,
          F.compactBoundary(
            { trigger: "auto", pre_tokens: 170_000, post_tokens: 40_000 },
            { uuid: uuid(197), sessionId: sourceSessionId },
          ),
        );
        assert.isNull(yield* Fiber.join(native));
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(198), sessionId: sourceSessionId, result: "continue" }),
        );
        yield* h.awaitTerminal(1);
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut[0]}\n`);
        yield* h.startTurn("Continue the steps");
        const pending = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
        // Waiting for a long turn to end must not fail the attempt.
        yield* TestClock.adjust("1 hour");
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(199), sessionId: sourceSessionId, result: "step one done" }),
        );
        yield* h.awaitTerminal(2);
        assert.isNull(yield* Fiber.join(pending));
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut.join("\n")}\n`);
        serverListening = true;
        assert.isNull(yield* prepare);
        serverListening = false;
        const prepared = yield* prepare;
        assert.isNotNull(prepared);
        assert.equal(yield* fileSystem.readFileString(sourcePath), `${beforeCut.join("\n")}\n`);
        const applyInput = {
          providerThread: {
            ...h.providerThread,
            nativeMetadata: {
              claudeAttachmentBudget: { bytesUsed: 28 * 1024 * 1024, pagesUsed: 100 },
            },
          },
          prepared,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        };
        assert.equal(prepared.sourceNativeThreadId, sourceSessionId);
        assert.equal(prepared.cutPoint, uuid(3));
        assert.equal(prepared.afterTokenCount, 8_000);
        assert.equal(prepared.tokensAtCut, 50_000);
        assert.notEqual(prepared.nativeThreadId, sourceSessionId);

        const [mainQuery, compactionQuery] = h.claude.openedInputs();
        // The thread has full access; its copy may not run a tool even when a rule allows it.
        assert.equal(mainQuery!.options.permissionMode, "bypassPermissions");
        const copyOptions = compactionQuery!.options;
        assert.equal(copyOptions.permissionMode, "default");
        assert.isUndefined(copyOptions.allowDangerouslySkipPermissions);
        assert.isUndefined(copyOptions.allowedTools);
        const signal = yield* Effect.abortSignal;
        const asked = yield* Effect.promise(() =>
          copyOptions.canUseTool!("Bash", {}, { signal, toolUseID: "tool", requestId: "request" }),
        );
        assert.equal(asked?.behavior, "deny");
        const [everyTool] = copyOptions.hooks!.PreToolUse!;
        assert.isUndefined(everyTool!.matcher);
        const hooked = yield* Effect.promise(() =>
          everyTool!.hooks[0]!({} as never, "tool", { signal }),
        );
        assert.nestedPropertyVal(hooked, "hookSpecificOutput.permissionDecision", "deny");
        assert.equal(compactionQuery?.options.resume, prepared.nativeThreadId);
        assert.equal(compactionQuery?.options.model, mainQuery?.options.model);
        assert.deepInclude(compactionQuery?.options.settings, {
          precomputeCompactionEnabled: false,
        });
        assert.isTrue(compactionQuery?.untracked);
        assert.isFunction(mainQuery?.options.onUserDialog);
        for (const key of [
          "sessionId",
          "resumeSessionAt",
          "onUserDialog",
          "supportedDialogKinds",
          "onElicitation",
        ]) {
          assert.notProperty(compactionQuery?.options ?? {}, key);
        }
        assert.equal(h.claude.offers()[2]?.message.content, "/compact");
        // Applying waits for the turn boundary.
        yield* h.startTurn("Finish the steps");
        assert.equal(
          yield* h.runtime.applyPreparedCompaction!(applyInput),
          applyInput.providerThread,
        );

        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut, ...afterCut].join("\n")}\n`,
        );
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(200), sessionId: sourceSessionId, result: "done" }),
        );
        yield* h.awaitTerminal(3);

        // Staleness guards: self-compacted, rewound, unowned sibling branch, externally continued fork.
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[
            ...beforeCut,
            ...afterCut,
            encodeJsonString({
              type: "system",
              subtype: "compact_boundary",
              uuid: uuid(300),
              parentUuid: null,
              logicalParentUuid: uuid(6),
              sessionId: sourceSessionId,
            }),
          ].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut.slice(0, 2), entry(7, "user", "Rewound").replace(`"parentUuid":"${uuid(6)}"`, `"parentUuid":"${uuid(2)}"`)].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[
            ...beforeCut,
            encodeJsonString({
              ...JSON.parse(entry(7, "assistant", toolUse("tool-3"), "tool_use")),
              parentUuid: uuid(4),
            }),
            entry(8, "user", toolResult("tool-3", "SIBLING-FACT")),
            ...afterCut,
          ].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));

        const forkPath = NodePath.join(projectDir, `${prepared.nativeThreadId}.jsonl`);
        const originalFork = yield* fileSystem.readFileString(forkPath);
        // An interrupted /compact leaves the synthetic stop without a boundary.
        const rows = originalFork.trimEnd().split("\n");
        const boundary = rows.findIndex((line) => JSON.parse(line).subtype === "compact_boundary");
        const interrupted = rows.slice(0, boundary).join("\n");
        yield* fileSystem.writeFileString(forkPath, interrupted);
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* h.runtime.discardPreparedCompaction!(prepared);
        assert.isFalse(yield* fileSystem.exists(forkPath));
        // Another Claude client continued the fork. Neither apply nor cleanup may take it.
        const continuedFork = originalFork + entry(9, "user", "another session");
        yield* fileSystem.writeFileString(forkPath, continuedFork);
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* h.runtime.discardPreparedCompaction!(prepared);
        assert.equal(yield* fileSystem.readFileString(forkPath), continuedFork);
        yield* fileSystem.writeFileString(forkPath, originalFork);

        // Half-written last line at turn end: closing process 0 finishes writing afterCut.
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut, afterCut[0]].join("\n")}\n${afterCut[1]!.slice(0, 40)}`,
        );
        // Moving to the copy would end the agent's dev server with process 0.
        serverListening = true;
        const closesBefore = h.claude.closeCount();
        assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.providerThread));
        assert.equal(
          yield* h.runtime.applyPreparedCompaction!(applyInput),
          applyInput.providerThread,
        );
        assert.equal(h.claude.closeCount(), closesBefore);
        serverListening = false;
        assert.isFalse(yield* h.runtime.preparedCompactionBlocked!(h.providerThread));
        const applied = yield* h.runtime.applyPreparedCompaction!(applyInput);
        assert.equal(applied?.nativeThreadRef?.nativeId, prepared.nativeThreadId);
        const retained = applied?.nativeMetadata?.claudeAttachmentBudget;
        assert.equal(retained?.pagesUsed, 3);
        assert.isAtLeast(retained!.bytesUsed, 3 * pdfBlock.source.data.length);
        assert.isBelow(retained!.bytesUsed, 1536);

        const copyLines = (yield* fileSystem.readFileString(forkPath))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const tail = copyLines.slice(copyLines.findIndex((l) => l.uuid === uuid(101)) + 2);
        assert.deepEqual(
          tail.map((l) => l.forkedFrom?.messageUuid ?? l.type),
          [uuid(4), uuid(5), uuid(6), uuid(9), "last-prompt"],
        );
        assert.equal(tail[0].parentUuid, uuid(101));
        assert.equal(tail[4].leafUuid, tail[3].uuid);
        assert.include(encodeJsonString(tail[1].message), "TAIL-FACT");

        const now = yield* DateTime.now;
        const target = {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-bg-compaction"),
          appRunOrdinal: 1,
          providerTurn: {
            id: ProviderTurnId.make("provider-turn-bg-compaction"),
            providerThreadId: h.providerThread.id,
            nodeId: NodeId.make("node-bg-compaction"),
            runAttemptId: RunAttemptId.make("attempt-claude-bg-compaction"),
            nativeTurnRef: {
              driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
              nativeId: uuid(6),
              strength: "weak",
            },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        } as const;
        const rolledBack = yield* h.runtime.rollbackThread({
          providerThread: applied!,
          target,
          providerThreadTurns: [],
        });
        assert.equal(rolledBack.providerThread.nativeConversationHeadRef?.nativeId, tail[2].uuid);

        // Multi-hop rollback across 5 chained compaction copies.
        let newest = { sessionId: prepared.nativeThreadId, uuid: tail[2].uuid as string };
        for (let hop = 1; hop <= 5; hop++) {
          const nextCopy = {
            sessionId: `33333333-3333-4333-8333-${String(hop).padStart(12, "0")}`,
            uuid: `cccccccc-0000-4000-8000-${String(hop).padStart(12, "0")}`,
          };
          yield* fileSystem.writeFileString(
            NodePath.join(projectDir, `${nextCopy.sessionId}.jsonl`),
            `${encodeJsonString({
              type: "assistant",
              uuid: nextCopy.uuid,
              parentUuid: null,
              sessionId: nextCopy.sessionId,
              cwd: "/workspace",
              isSidechain: false,
              timestamp: "2026-12-10T00:00:00.000Z",
              message: { role: "assistant", content: [{ type: "text", text: "done" }] },
              forkedFrom: { sessionId: newest.sessionId, messageUuid: newest.uuid },
            })}\n`,
          );
          newest = nextCopy;
        }
        const afterHops = yield* h.runtime.rollbackThread({
          providerThread: {
            ...applied!,
            nativeThreadRef: { ...applied!.nativeThreadRef!, nativeId: newest.sessionId },
          },
          target,
          providerThreadTurns: [],
        });
        assert.equal(afterHops.providerThread.nativeConversationHeadRef?.nativeId, newest.uuid);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("compacts a copy whose cut still records background tasks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-task-",
      });
      const sourceSessionId = "33333333-3333-4333-8333-333333333333";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `cccccccc-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "tool_use" },
        });
      const transcript = [
        entry(1, "user", [{ type: "text", text: "Start the build in the background" }]),
        // Recorded from Claude Code 2.1.358: each of these makes a resumed copy answer for the task.
        ...[
          { status: "async_launched", agentId: "agent-1" },
          { status: "async_launched", taskId: "workflow-1", runId: "wf_1" },
          { success: true, resumedAgentId: "agent-1" },
          { taskId: "monitor-1", timeoutMs: 0, persistent: true },
        ].flatMap((toolUseResult, launch) => [
          entry(2 * launch + 2, "assistant", [
            { type: "tool_use", id: `tool-${launch}`, name: "Launch", input: {} },
          ]),
          encodeJsonString({
            ...JSON.parse(
              entry(2 * launch + 3, "user", [
                { type: "tool_result", tool_use_id: `tool-${launch}`, content: "Running" },
              ]),
            ),
            toolUseResult,
          }),
        ]),
        encodeJsonString({
          ...JSON.parse(entry(10, "user", undefined)),
          type: "attachment",
          message: undefined,
          attachment: { type: "task_status", taskId: "bg-build", status: "running" },
        }),
        entry(11, "assistant", [{ type: "tool_use", id: "tool-done", name: "Bash", input: {} }]),
        entry(12, "user", [{ type: "tool_result", tool_use_id: "tool-done", content: "ok" }]),
        entry(13, "assistant", [{ type: "tool_use", id: "tool-open", name: "Bash", input: {} }]),
      ];
      yield* fileSystem.writeFileString(sourcePath, `${transcript[0]}\n`);

      const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapterV2.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      const sessionScope = yield* Scope.fork(yield* Effect.scope);
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "120000" },
        runtimePolicy: { cwd: configDir },
        query: {
          sessionId: sourceSessionId,
          // A large session takes longer to copy than the worker's usual limit.
          onForkSession: (input) => {
            assert.equal(input.timeout, "20 minutes");
            return realRunner.forkSession(input);
          },
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              const copied = yield* fileSystem.readFileString(
                NodePath.join(projectDir, `${copyId}.jsonl`),
              );
              assert.deepEqual(
                copied
                  .trim()
                  .split("\n")
                  .map((line) => JSON.parse(line))
                  .flatMap((row) => row.toolUseResult ?? row.attachment ?? []),
                [
                  { agentId: "agent-1" },
                  { taskId: "workflow-1", runId: "wf_1" },
                  { success: true },
                  { timeoutMs: 0, persistent: true },
                  { type: "task_status", status: "running" },
                ],
              );
              // Recorded from Claude Code 2.1.321: the copy first reports the inherited job,
              // settles that with its own result, and only then runs the queued /compact.
              yield* ctrl.emitAll(
                [
                  F.taskNotification({
                    taskId: "bg-build",
                    toolUseId: "tool-1",
                    status: "stopped",
                    sessionId: copyId,
                  }),
                  F.result({ uuid: uuid(100), sessionId: copyId, result: "" }),
                  F.compactBoundary(
                    { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                    { uuid: uuid(101), sessionId: copyId },
                  ),
                  F.result({ uuid: uuid(102), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }).pipe(Effect.orDie),
        },
      }).pipe(Scope.provide(sessionScope));
      yield* h.startTurn("Start the build in the background");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "started" }),
      );
      yield* h.awaitTerminal(1);
      yield* fileSystem.writeFileString(sourcePath, `${transcript.join("\n")}\n`);

      const prepare = h.runtime.prepareCompaction!({
        providerThread: h.providerThread,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      });
      const projectSettings = NodePath.join(configDir, ".claude");
      yield* fileSystem.makeDirectory(projectSettings);
      const userSettings = NodePath.join(configDir, "settings.json");
      const settings = NodePath.join(projectSettings, "settings.json");
      const localSettings = NodePath.join(projectSettings, "settings.local.json");
      yield* fileSystem.writeFileString(userSettings, '{"precomputeCompactionEnabled":false}');
      assert.isNull(yield* prepare);
      yield* fileSystem.writeFileString(userSettings, '{"precomputeCompactionEnabled":true}');
      yield* fileSystem.writeFileString(settings, '{"precomputeCompactionEnabled":false}');
      assert.isNull(yield* prepare);
      yield* fileSystem.writeFileString(settings, '{"precomputeCompactionEnabled":true}');
      yield* fileSystem.writeFileString(localSettings, '{"precomputeCompactionEnabled":false,}');
      assert.isNull(yield* prepare);
      yield* fileSystem.writeFileString(localSettings, '{"disableAllHooks":true}');
      assert.isNull(yield* prepare);
      assert.lengthOf(h.claude.openedInputs(), 1);
      yield* fileSystem.writeFileString(localSettings, "{}");
      const prepared = yield* prepare;
      assert.isNotNull(prepared);
      assert.equal(prepared.afterTokenCount, 8_000);
      assert.equal(prepared.tokensAtCut, 50_000);

      // A session that closes during a turn never reports its end.
      yield* h.startTurn("Keep building");
      const waiting = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Scope.close(sessionScope, Exit.void);
      assert.isNull(yield* Fiber.join(waiting));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("does not fail a background compaction once the session file reaches 2 GiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-2gib-",
      });
      const sourceSessionId = "55555555-5555-4555-8555-555555555555";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "tool_use" },
        });
      const transcript = `${[
        entry(1, "user", [{ type: "text", text: "Run the step" }]),
        entry(2, "assistant", [{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }]),
        entry(3, "user", [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }]),
      ].join("\n")}\n`;
      yield* fileSystem.writeFileString(sourcePath, transcript);

      const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapterV2.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        query: {
          sessionId: sourceSessionId,
          onForkSession: realRunner.forkSession,
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              yield* ctrl.emitAll(
                [
                  F.compactBoundary(
                    { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                    { uuid: uuid(100), sessionId: copyId },
                  ),
                  F.result({ uuid: uuid(101), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }),
        },
      }).pipe(
        // The padding is a sparse hole; streaming it would only cost time.
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          stream: (path, options) =>
            fileSystem.stream(
              path,
              path === sourcePath ? { bytesToRead: Buffer.byteLength(transcript) } : options,
            ),
        }),
      );
      yield* h.startTurn("Run the step");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "done" }),
      );
      yield* h.awaitTerminal(1);

      const prepare = h.runtime.prepareCompaction!({
        providerThread: h.providerThread,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      });
      assert.isNotNull(yield* prepare);
      yield* fileSystem.truncate(sourcePath, 2 ** 31);
      const exit = yield* Effect.exit(prepare);
      assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("removes a failed copy that only answered an inherited task notification", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-notified-",
      });
      const sourceSessionId = "44444444-4444-4444-8444-444444444444";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `dddddddd-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "end_turn" },
        });
      const transcript = [
        entry(1, "user", [{ type: "text", text: "Summarize the repository" }]),
        entry(2, "assistant", [{ type: "text", text: "It is a small CLI." }]),
      ];
      yield* fileSystem.writeFileString(sourcePath, `${transcript[0]}\n`);
      const realRunner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapterV2.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      let copyPath: string | undefined;
      let stopWorker = true;
      const notification =
        "<task-notification>\n<task-id>bg-build</task-id>\n<status>stopped</status>\n" +
        "<summary>Background shell command didn't finish before the previous session ended</summary>\n" +
        "</task-notification>";
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "120000" },
        runtimePolicy: { cwd: configDir },
        query: {
          sessionId: sourceSessionId,
          // A worker stopped after writing the copy never reports its id.
          onForkSession: (input) =>
            realRunner.forkSession(input).pipe(
              Effect.filterOrElse(
                () => !stopWorker,
                () => Effect.interrupt,
              ),
            ),
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              copyPath = NodePath.join(projectDir, `${copyId}.jsonl`);
              const copied = (yield* fileSystem.readFileString(copyPath)).trimEnd().split("\n");
              const head = JSON.parse(copied.findLast((line) => line.includes('"uuid"'))!).uuid;
              // Recorded from Claude Code 2.1.321: an inherited job's notification is queued and
              // written as a system-origin user entry before /compact, which then never compacts.
              const written = [
                {
                  type: "queue-operation",
                  operation: "enqueue",
                  sessionId: copyId,
                  content: notification,
                },
                { type: "queue-operation", operation: "dequeue", sessionId: copyId },
                {
                  type: "queue-operation",
                  operation: "enqueue",
                  sessionId: copyId,
                  content: "/compact",
                },
                {
                  type: "user",
                  uuid: uuid(50),
                  parentUuid: head,
                  isSidechain: false,
                  sessionId: copyId,
                  origin: { kind: "task-notification" },
                  promptSource: "system",
                  queueSkipAttachments: true,
                  queueTranscriptOnly: true,
                  message: { role: "user", content: notification },
                },
                { type: "queue-operation", operation: "dequeue", sessionId: copyId },
              ];
              yield* fileSystem.writeFileString(
                copyPath,
                `${[...copied, ...written.map((row) => encodeJsonString(row))].join("\n")}\n`,
              );
              yield* ctrl.emitAll(
                [
                  F.taskNotification({
                    taskId: "bg-build",
                    toolUseId: "tool-1",
                    status: "stopped",
                    sessionId: copyId,
                  }),
                  F.result({ uuid: uuid(100), sessionId: copyId, result: "" }),
                  F.result({ uuid: uuid(101), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }).pipe(Effect.orDie),
        },
      });
      yield* h.startTurn("Summarize the repository");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "done" }),
      );
      yield* h.awaitTerminal(1);
      yield* fileSystem.writeFileString(sourcePath, `${transcript.join("\n")}\n`);

      const prepare = Effect.exit(
        Effect.scoped(
          h.runtime.prepareCompaction!({
            providerThread: h.providerThread,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(yield* prepare));
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${sourceSessionId}.jsonl`]);
      stopWorker = false;
      const exit = yield* prepare;
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "did not report the copy's size");
      assert.isDefined(copyPath);
      assert.isTrue(yield* fileSystem.exists(sourcePath));
      // The copy holds only inherited history and Claude's own notification; nothing else owns it.
      assert.isFalse(yield* fileSystem.exists(copyPath!));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "forgets the measured threshold when a refusal moves the session to another model",
    () =>
      Effect.gen(function* () {
        const sessionId = "55555555-5555-4555-8555-555555555555";
        const h = yield* makeClaudeHarness({
          environment: {},
          backgroundCompaction: true,
          query: {
            sessionId,
            onForkSession: () => Effect.die("unexpected fork"),
            onOpen: () => Effect.void,
            autoCompactThreshold: Effect.succeed(900_000),
          },
        });
        yield* h.startTurn("Hello.", {
          modelSelection: {
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-opus-5-5",
          },
        });
        yield* h.claude.emitTo(
          0,
          frame({
            type: "assistant",
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000001",
            session_id: sessionId,
            message: {
              id: "msg-1",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content: [{ type: "text", text: "Hi." }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 50_000, output_tokens: 10 },
            },
          }),
        );
        const threshold = h.runtime.compactionThreshold!(sessionId);
        yield* Effect.yieldNow.pipe(
          Effect.andThen(threshold),
          Effect.repeat({ until: (tokens) => tokens === 900_000, times: 1_000 }),
        );
        assert.equal(yield* threshold, 900_000);

        yield* h.claude.emitTo(
          0,
          frame({
            type: "system",
            subtype: "model_refusal_fallback",
            trigger: "refusal",
            direction: "retry",
            scope: "session",
            original_model: "claude-opus-5-5",
            fallback_model: "claude-opus-4-8",
            request_id: null,
            content: "Switched to Claude Opus 4.8",
            uuid: "00000000-0000-4000-8000-000000000002",
            session_id: sessionId,
          }),
        );
        assert.deepEqual(yield* h.nextModelChange, {
          from: "claude-opus-5-5",
          to: "claude-opus-4-8",
        });
        assert.isUndefined(yield* threshold);
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});
