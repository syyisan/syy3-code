import {
  CommandId,
  EventId,
  threadMoveMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { keptWorktreeNote } from "../vcs/worktreeRemoval.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import { refuseProviderForThread } from "./ProjectConfigWithholding.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const IMPORT_EVENT_PREFIX = "thread-import:v1";

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, keptWorktree: Schema.optional(Schema.String), cause: Schema.Defect() },
) {
  override get message(): string {
    const failed = "The thread could not be imported.";
    return this.keptWorktree === undefined
      ? failed
      : `${failed} ${keptWorktreeNote(this.keptWorktree)}`;
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

/**
 * This environment will never import this handoff: the refusal is recorded, so an earlier request
 * for it that arrives later is refused too. Only then may the source take turns again.
 */
export class ThreadImportRefusedError extends Schema.TaggedError<ThreadImportRefusedError>()(
  "ThreadImportRefusedError",
  { threadId: ThreadId, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** The import's own upload cannot be used. It decides nothing: another upload may still do. */
export class ThreadImportUploadError extends Schema.TaggedError<ThreadImportUploadError>()(
  "ThreadImportUploadError",
  { reason: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export type ThreadImportError =
  | ThreadImportRefusedError
  | ThreadImportUploadError
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  /** Returns the checkout's path when it had to stay and the sender may be told it. */
  readonly undo: Effect.Effect<string | null>;
  /** Spends what it was made from (a pending upload), only after the thread is durably written. */
  readonly commit?: Effect.Effect<void>;
}

export interface ImportedConversation {
  readonly messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>;
  readonly undo: Effect.Effect<void>;
  readonly commit: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 * An import outlives its request, which a tunnel can cut; a retry waits for the same import.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: (
      input: OrchestratorMcpThreadImportInput & {
        readonly projectId: ProjectId;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /**
         * Prepares the thread's checkout, only when this import creates the thread. A failure
         * refuses the handoff for good, except one about the upload.
         */
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ImportedWorkspace, OrchestratorMcpFailure | ThreadImportUploadError>;
        readonly conversation?: (
          threadId: ThreadId,
          reserve: (
            ids: ReadonlyArray<string>,
          ) => Effect.Effect<void, AttachmentClaims.AttachmentClaimError>,
        ) => Effect.Effect<ImportedConversation, OrchestratorMcpFailure | ThreadImportUploadError>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError>;
    /**
     * Refuses a handoff for good when it has no place to land here. One that already landed is not
     * refused: it fails undecided, so its source keeps asking.
     */
    readonly refuseImport: (
      source: OrchestratorMcpThreadImportInput["source"],
      reason: string,
    ) => Effect.Effect<never, ThreadImportRefusedError | ThreadImportWriteError>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

type ImportInput = Parameters<ThreadImportService["Service"]["importThread"]>[0];

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const providers = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const crypto = yield* Digest.Digest;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const random = yield* SecureRandom.SecureRandom;
  const imports = yield* KeyedLock.make<ThreadId>();
  const running = yield* FiberMap.make<
    ThreadId,
    OrchestratorMcpThreadImportResult,
    ThreadImportError
  >();

  /** The thread an import of `source` creates here, the same on every retry. */
  const importedThreadId = (source: OrchestratorMcpThreadImportInput["source"]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
        ),
      )
      .pipe(
        Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
        Effect.orDie,
      );

  const refusalId = (threadId: ThreadId) =>
    CommandId.make(`command:thread-import:${threadId}:refused`);
  /** The id could hold another command's receipt; only this handoff's refusal refuses it. */
  const isRefusal = (threadId: ThreadId, receipt: CommandReceiptStore.CommandReceiptV2) =>
    receipt.status === "rejected" &&
    receipt.commandType === "thread.import" &&
    receipt.threadId === threadId;

  /** Records the refusal before anyone hears of it; unrecorded, it decides nothing. */
  const refuse = Effect.fn("ThreadImportService.refuse")(function* (
    threadId: ThreadId,
    reason: string,
  ) {
    const saved = yield* sink
      .commitRejectedCommand({
        commandId: refusalId(threadId),
        threadId,
        commandType: "thread.import",
        rejectedAt: yield* DateTime.now,
        error: reason,
      })
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    if (!isRefusal(threadId, saved)) {
      return yield* new ThreadImportWriteError({
        threadId,
        cause: `Command ${saved.commandId} already holds another receipt.`,
      });
    }
    return yield* new ThreadImportRefusedError({ threadId, reason: saved.error ?? reason });
  });

  const refuseImport: ThreadImportService["Service"]["refuseImport"] = Effect.fn(
    "ThreadImportService.refuseImport",
  )(function* (source, reason) {
    const threadId = yield* importedThreadId(source);
    return yield* imports.withLock(
      threadId,
      threads.getThreadShell(threadId).pipe(
        Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
        Effect.flatMap((existing) =>
          existing === null
            ? refuse(threadId, reason)
            : Effect.fail(new ThreadImportWriteError({ threadId, cause: reason })),
        ),
      ),
    );
  });

  const historyEvents = (
    threadId: ThreadId,
    messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>,
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  const runImport = Effect.fn("ThreadImportService.runImport")(function* (
    threadId: ThreadId,
    input: ImportInput,
  ) {
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
        let landed = existing;
        let workspace: ImportedWorkspace | undefined;
        let keptWorktree: string | null = null;
        if (existing === null) {
          const refused = yield* receipts
            .getByCommandId(refusalId(threadId))
            .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
          if (Option.isSome(refused) && isRefusal(threadId, refused.value)) {
            return yield* new ThreadImportRefusedError({
              threadId,
              reason: refused.value.error ?? "This move was refused.",
            });
          }
          // Refused before anything is written: the source would be left read-only for a thread
          // that cannot run. A retry of an import that landed still confirms it.
          const { instanceId } = input.modelSelection;
          const adapter = yield* providers
            .get(instanceId)
            .pipe(
              Effect.catch(() =>
                refuse(
                  threadId,
                  `This environment has no provider "${instanceId}", which the thread uses. Set it up here, then move the thread again.`,
                ),
              ),
            );
          yield* refuseProviderForThread(adapter, {
            id: threadId,
            linkOrigin: input.linkOrigin,
          }).pipe(Effect.catch((error) => refuse(threadId, error.message)));
          workspace =
            input.workspace === undefined
              ? undefined
              : yield* input.workspace(threadId).pipe(
                  Effect.catchTags({
                    OrchestratorMcpFailure: (error) => refuse(threadId, error.message),
                  }),
                );
          let cleanup: { id: string; threadId: ThreadId } | undefined;
          const reserve = Effect.fn("ThreadImportService.reserveAttachments")(function* (
            ids: ReadonlyArray<string>,
          ) {
            if (ids.length === 0) return;
            const attempt = yield* random.uuidV4();
            const commandId = CommandId.make(`command:thread-import:attachments:${attempt}`);
            const id = `effect:${commandId}:attachment.cleanup`;
            // An abandoned attempt must not hold the new thread's own outbox lane.
            const cleanupThreadId = ThreadId.make(`thread:import-attachments:${attempt}`);
            yield* outbox
              .enqueue([
                {
                  id,
                  commandId,
                  threadId: cleanupThreadId,
                  availableAt: DateTime.add(yield* DateTime.now, { hours: 24 }),
                  request: { type: "attachment.cleanup", attachmentIds: ids },
                },
              ])
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AttachmentClaims.AttachmentClaimError({
                      message: "The imported attachments could not be reserved.",
                      cause,
                    }),
                ),
              );
            cleanup = { id, threadId: cleanupThreadId };
            yield* outbox.notifyAvailable(["housekeeping"]);
          });
          const history = yield* (
            input.conversation?.(threadId, reserve).pipe(
              Effect.onError(() => workspace?.undo ?? Effect.void),
              Effect.catchTags({
                OrchestratorMcpFailure: (error) => refuse(threadId, error.message),
              }),
            ) ?? Effect.undefined
          );
          const undo = Effect.andThen(
            history?.undo ?? Effect.void,
            workspace?.undo ?? Effect.succeed(null),
          );
          const commit = Effect.andThen(
            history?.commit ?? Effect.void,
            workspace?.commit ?? Effect.void,
          );
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            ...(input.group ? { group: input.group } : {}),
            ...(input.toolOverrides ? { toolOverrides: input.toolOverrides } : {}),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            movedFrom: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
            },
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: input.pin?.pinnedAt ?? null,
            pinOrderKey: input.pin?.orderKey ?? null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          landed = yield* sink
            .write({
              ...(cleanup === undefined
                ? {}
                : {
                    // This runs in the same transaction that makes the thread and its messages visible.
                    onlyIf: outbox
                      .cancelUnsettled({
                        threadId: cleanup.threadId,
                        effectIds: [cleanup.id],
                        effectTypes: ["attachment.cleanup"],
                        reason: "The attachments belong to the imported thread.",
                        pendingOnly: true,
                      })
                      .pipe(
                        Effect.map((cancelled) => cancelled.length === 1),
                        Effect.orElseSucceed(() => false),
                      ),
                  }),
              events: [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: input.modelSelection.instanceId,
                  occurredAt: now,
                  payload: thread,
                },
                ...historyEvents(threadId, history?.messages ?? input.messages),
              ],
            })
            .pipe(
              Effect.flatMap((written) =>
                cleanup !== undefined && written.length === 0
                  ? Effect.fail(
                      new ThreadImportUploadError({
                        reason: "The attachment reservation expired.",
                      }),
                    )
                  : Effect.succeed(null),
              ),
              // A concurrent retry may have written the same events first.
              Effect.catchCause((cause) =>
                threads.getThreadShell(threadId).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (raced): raced is NonNullable<typeof raced> => raced !== null,
                    () => Effect.failCause(cause),
                  ),
                ),
              ),
              // The checkout was made for a thread that now does not exist.
              Effect.tapError(() =>
                Effect.map(undo, (kept) => {
                  keptWorktree = kept;
                }),
              ),
              // An interrupt can land after the write committed; the thread then owns the checkout.
              Effect.onInterrupt(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) => (written === null ? undo : commit)),
                  // A lookup that fails says nothing about the write: keep the checkout.
                  Effect.ignore,
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new ThreadImportWriteError({
                    threadId,
                    ...(keptWorktree === null ? {} : { keptWorktree }),
                    cause,
                  }),
              ),
            );
          yield* history?.commit ?? Effect.void;
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        yield* workspace?.commit ?? Effect.void;
        return landed === null;
      }),
    );
    yield* unpinCopy(threadId, input.source);
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created, runId };
  });

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source);
    const start = yield* FiberMap.runtime(running)<never>();
    // Nothing yields from this lookup to `start`, so only one import runs per thread.
    const current = FiberMap.getUnsafe(running, threadId);
    if (Option.isSome(current)) {
      yield* Fiber.await(current.value);
      return yield* importThread(input);
    }
    return yield* Fiber.join(start(threadId, runImport(threadId, input)));
  });

  /**
   * A thread moving back leaves the copy it once left here read-only. The pin came along with the
   * thread, so the copy gives up its own.
   */
  const unpinCopy = Effect.fn("ThreadImportService.unpinCopy")(
    function* (threadId: ThreadId, source: OrchestratorMcpThreadImportInput["source"]) {
      const { threads: listed } = yield* threads.getShellSnapshot({ location: "active" });
      const copy = listed.find(
        ({ handoff, pinnedAt }) =>
          pinnedAt != null &&
          handoff?.state === "departed" &&
          handoff.environmentId === source.environmentId &&
          handoff.threadId === source.threadId,
      );
      if (copy === undefined) return;
      yield* threads.dispatch({
        type: "thread.unpin",
        commandId: CommandId.make(`command:thread-import:${threadId}:unpin-copy`),
        threadId: copy.id,
      });
    },
    // The thread already landed; a pin left behind must not fail its move.
    Effect.catch((cause) => Effect.logWarning("thread-import.unpin-copy-failed", { cause })),
  );

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (threadId: ThreadId, input: ImportInput): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread, refuseImport });
});

export const layer = Layer.effect(ThreadImportService, make);
