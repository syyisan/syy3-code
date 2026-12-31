import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type UserInputAttachments,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
} from "./testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

const NOW = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");

const answeredRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly attachmentsByQuestionId: UserInputAttachments;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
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
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
        questionAnswer: {
          requestId: input.requestId,
          answers: {},
          attachmentsByQuestionId: input.attachmentsByQuestionId,
        },
      },
    },
  },
];

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("leaves an async answer's text alone so its files travel as message attachments", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const threadId = ThreadId.make("thread-async-answer");
    const requestId = RuntimeRequestId.make("request-async");
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-async"),
      threadId,
      requestId,
      answers: { q: "" },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: layerFailingDispatchHandler(captured),
          getThreadRecords: () =>
            Effect.succeed({
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: null,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW,
                  resolvedAt: null,
                },
              ],
            } as unknown as Effect.Success<
              ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
            >),
        }),
      ),
      Effect.result,
    );
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    if (command.type !== "runtime-request.respond") throw new Error("expected a response");
    expect(command.answers).toEqual({ q: "" });
    expect(command.attachmentsByQuestionId?.q).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the command was already rejected", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-rejected"),
      threadId: ThreadId.make("thread-rejected"),
      requestId: RuntimeRequestId.make("request-rejected"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "rejected earlier",
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-rejected-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when dispatch replays an earlier accepted response", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-replay");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const earlierAttachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("thread-replay-00000000-0000-4000-8000-0000000000aa"),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`),
      new Uint8Array([4, 4, 4]),
    );
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-replay",
      attachmentsByQuestionId: { q: [earlierAttachment] },
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-replay"),
      threadId,
      requestId: RuntimeRequestId.make("request-replay"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-replay-"),
      ),
    ).toEqual([`${earlierAttachment.id}.png`]);
    expect(
      NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`)),
    ).toEqual(Buffer.from([4, 4, 4]));
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retried response re-claims the preserved pending uploads", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-retry");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const lateId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-retry"),
      threadId,
      requestId: RuntimeRequestId.make("request-retry"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: lateId,
            name: "late.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layerFailingDispatch(captured)),
      Effect.result,
    );
    expect(first._tag).toBe("Failure");
    expect(captured).toHaveLength(0);

    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${lateId}.png`),
      new Uint8Array([7, 7]),
    );
    const retry = yield* dispatchCommand(command).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (dispatched) => {
            captured.push(dispatched);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
      ),
      Effect.result,
    );
    expect(retry._tag).toBe("Success");
    const dispatched = captured[0]!;
    expect(dispatched.type).toBe("runtime-request.respond");
    if (dispatched.type !== "runtime-request.respond") return;
    for (const attachment of [
      ...(dispatched.attachmentsByQuestionId?.q1 ?? []),
      ...(dispatched.attachmentsByQuestionId?.q2 ?? []),
    ]) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(path).not.toBeNull();
      expect(NodeFS.existsSync(path!)).toBe(true);
    }
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-retry-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("refuses a queued edit that keeps a file another edit already deleted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const storedFile = (name: string) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-queued-edit")!),
      name,
      mimeType: "image/png",
      sizeBytes: 3,
    });
    const kept = storedFile("kept.png");
    const deleted = storedFile("deleted.png");
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${kept.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const edit = (attachments: ReadonlyArray<typeof kept>) =>
      dispatchCommand({
        type: "queued-run.edit",
        commandId: CommandId.make(`queued-edit-${attachments.length}`),
        threadId: ThreadId.make("thread-queued-edit"),
        runId: RunId.make("run-queued-edit"),
        text: "Edited from a stale view.",
        attachments,
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) =>
              Effect.succeed(captured.some((command) => command.commandId === commandId)),
          }),
        ),
        Effect.result,
      );

    yield* edit([kept]);
    expect(captured).toHaveLength(1);
    const result = yield* edit([kept, deleted]);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    // A retry of the accepted edit replays its receipt even after a later cleanup removed its file.
    NodeFS.rmSync(NodePath.join(config.attachmentsDir, `${kept.id}.png`));
    yield* edit([kept]);
    expect(captured).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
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
  };
}

const threadCreatedEvent = (
  id: string,
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId: thread.providerInstanceId,
  occurredAt: now,
  payload: thread,
});

/** Real thread management over an in-memory database, so receipts are the stored ones. */
function layerReceiptThreads(name: string) {
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  return ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerOrchestrator),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(
        Layer.provide(layerOrchestrator),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );
}

/** An upload the client still names after its file left the server. */
const expiredUpload = () => ({
  type: "image" as const,
  id: ChatAttachmentId.make(createPendingAttachmentId()!),
  name: "expired.png",
  mimeType: "image/png",
  sizeBytes: 3,
});

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const rejections = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        const input = {
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        } as const;
        return yield* Effect.forEach([[], [expiredUpload()]], (attachments) =>
          send({ ...input, attachments }).pipe(Effect.flip),
        );
      }).pipe(Effect.provide(layerReceiptThreads("thread-message-intake-rejected-send")));

      expect(rejections.map((rejection) => rejection.message)).toEqual([
        expect.stringContaining("The original reason."),
        expect.stringContaining("The original reason."),
      ]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each(["queued-run.edit", "message.dispatch"] as const)(
  "replays an accepted %s receipt even after its pending upload expires",
  (commandType) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
      const commandId = CommandId.make("edit-replay-pending");
      const pendingUpload = expiredUpload();
      const { replayed, missing } = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
        });
        yield* sink.commitCommand({
          commandId,
          commandType,
          threadId: thread.id,
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("intake:edit-replay:event"),
              type: "thread.metadata-updated",
              threadId: thread.id,
              occurredAt: now,
              payload: thread,
            },
          ],
        });
        const send = (id: CommandId) =>
          dispatchCommand({
            commandId: id,
            threadId: thread.id,
            text: "edited",
            attachments: [pendingUpload],
            ...(commandType === "queued-run.edit"
              ? { type: commandType, runId: RunId.make("queued-edit-replay") }
              : {
                  type: commandType,
                  messageId: MessageId.make("message-replay"),
                  createdBy: "user",
                  creationSource: "web",
                  dispatchMode: { type: "start_immediately" },
                }),
          });
        return {
          replayed: yield* send(commandId),
          missing: yield* send(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
        };
      }).pipe(Effect.provide(layerReceiptThreads("thread-message-intake-edit-replay")));

      expect(replayed.replayed).toBe(true);
      expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
        EventId.make("intake:edit-replay:event"),
      ]);
      expect(missing._tag).toBe("AttachmentClaimError");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each(["edit", "send", "refused send", "stored edit"] as const)(
  "an interrupted %s leaves only attachment copies a message uses",
  (kind) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cut-off");
      const commandId = CommandId.make("cut-off");
      const id = ChatAttachmentId.make(createPendingAttachmentId()!);
      const upload = {
        type: "image" as const,
        id,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${id}.png`),
        new Uint8Array([1, 2, 3]),
      );
      const copies = () =>
        NodeFS.readdirSync(config.attachmentsDir).filter((file) =>
          file.startsWith("thread-cut-off-"),
        );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("cut-off:thread", makeThread(threadId, now), now)],
        });
        if (kind === "stored edit") {
          const run = makeRun(threadId, RunId.make("run-cut-off"), now, { status: "queued" });
          yield* sink.write({
            events: [
              runEvent("cut-off:run", "run.created", run),
              messageUpdatedEvent(
                "cut-off:message",
                makeMessage(threadId, run.userMessageId, now, { role: "user", runId: run.id }),
                now,
              ),
            ],
          });
        }
        if (kind === "refused send") {
          yield* sink.commitRejectedCommand({
            commandId,
            threadId,
            commandType: "message.dispatch",
            rejectedAt: now,
            error: "The original reason.",
          });
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const claimed = yield* Deferred.make<void>();
        const request = yield* dispatchCommand(
          kind === "edit" || kind === "stored edit"
            ? {
                type: "queued-run.edit",
                commandId,
                threadId,
                runId: RunId.make("run-cut-off"),
                text: "photo",
                attachments: [upload],
              }
            : {
                type: "message.dispatch",
                commandId,
                threadId,
                messageId: MessageId.make("message-cut-off"),
                text: "photo",
                attachments: [upload],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "user",
                creationSource: "web",
              },
        ).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, {
            ...threads,
            // Waits like a dispatch behind the thread lock, or loses the result of a stored edit.
            dispatch: (command) =>
              (kind === "stored edit" ? threads.dispatch(command) : Effect.void).pipe(
                Effect.andThen(Deferred.succeed(claimed, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(claimed);
        expect(copies()).toHaveLength(1);
        yield* Fiber.interrupt(request);
      }).pipe(Effect.provide(layerReceiptThreads("thread-message-intake-cut-off")));
      expect(copies()).toHaveLength(kind === "stored edit" ? 1 : 0);
    }).pipe(Effect.provide(layerIntakeTest)),
);
