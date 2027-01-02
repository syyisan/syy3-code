import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ProviderSessionId,
  ProviderThreadId,
  repositoryRewindCheckpoint,
  type RunAttemptId,
  ThreadId,
  TurnItemId,
  VcsProcessExitError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import { worktreeSetAsideMessage } from "@t3tools/shared/worktreeSetAside";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { addSavedCheckout } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import {
  CheckpointReplacedError,
  CheckpointRestoreError,
  CheckpointServiceV2,
  isOrphanedCheckout,
} from "./CheckpointService.ts";
import { isRecoverySummary, ranInLostSession } from "./ContextHandoffService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { guestShareAfterCancelledSend } from "./GuestShareDecider.ts";
import { isSentToTurn } from "./NotificationMailbox.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { queuedRunCancellationEvents } from "./queuedRunCancellation.ts";
import { BranchHeldByWorktreeError } from "../vcs/GitVcsDriver.ts";
import { RESTORE_REFUSED_OPERATION } from "../vcs/VcsDriver.ts";
import { retryIndexPublish } from "../vcs/GitVcsDriverCore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { isProviderLoadsProjectConfigError } from "./ProjectConfigWithholding.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

const WORKSPACE_IN_USE_MESSAGE =
  "Files could not be reverted because a program is still using this worktree's folder. Stop this thread's background tasks, and close terminals and apps open in the folder, then try again.";
const RELEASED_FOR_REWIND = "Released so a file rewind can replace the worktree folder.";

const SET_ASIDE_PREFIX = ".t3-replaced-";
// Inside a set-aside folder: the old worktree folder, and the new checkout a failed rewind drops.
const SET_ASIDE_FOLDER = "folder";
const DROPPED_CHECKOUT = "checkout";
// Holds the rewind's request and the worktree's path until the rewind commits. A rerun of that
// request finishes it; any other rewind only reports the folder, which the user may rely on by then.
// Without a request, as once its files were sorted out, no rewind finishes it.
const REWIND_MARK = "rewind-in-progress";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "workspace-in-use",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    /** Folders that still hold files of the worktree a failed rewind replaced. */
    setAside: Schema.optional(Schema.Array(Schema.String)),
    cause: Schema.optional(Schema.Defect()),
    conversationRewound: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "workspace-in-use":
        return WORKSPACE_IN_USE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isBranchHeldByWorktreeError = Schema.is(BranchHeldByWorktreeError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isVcsUnsupportedOperationError = Schema.is(VcsUnsupportedOperationError);
const isCheckpointReplacedError = Schema.is(CheckpointReplacedError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * Actionable failures retain their explanation. Internal identifiers and raw Git
 * output fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  const notPutBack = isCheckpointRestoreError(error.cause) ? (error.cause.notPutBack ?? []) : [];
  const message = [
    ...(error.conversationRewound === true
      ? ["The conversation was rewound, but the file restore failed."]
      : []),
    rollbackFailureReason(error),
    ...notPutBack.map(
      ({ cwd, checkpointRef }) =>
        `The submodule ${cwd} could not be put back as it was; Git still has its files there as ${checkpointRef}.`,
    ),
  ].join(" ");
  return error.setAside === undefined || error.setAside.length === 0
    ? message
    : `${message} Some of this worktree's files are still in ${error.setAside.join(", ")}.`;
}

function rollbackFailureReason(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "workspace-in-use" || error.reason === "shared-workspace")
    return error.message;
  if (
    isRuntimePolicyAboveCeilingError(error.cause) ||
    isProviderLoadsProjectConfigError(error.cause)
  )
    return error.cause.message;
  if (isBranchHeldByWorktreeError(error.cause)) return error.cause.message;
  const refusal = TaskFolders.taskFolderRefusal(error.cause);
  if (refusal !== undefined) return refusal;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  if (isCheckpointReplacedError(restoreCause)) return restoreCause.message;
  if (
    isVcsUnsupportedOperationError(restoreCause) &&
    restoreCause.operation === RESTORE_REFUSED_OPERATION
  )
    return restoreCause.detail;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : error.conversationRewound === true
      ? "The server could not finish reverting the files. Check the server logs before retrying."
      : ROLLBACK_FAILED_MESSAGE;
}

const isInUse = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "PermissionDenied" || reason._tag === "Busy";

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
    const checkoutRefusal = yield* TaskFolders.makeCheckoutRefusal;

    // Removes a set-aside folder that holds nothing of the user's; false if it holds anything else.
    const removeEmptied = Effect.fnUntraced(function* (aside: string) {
      const names = yield* fileSystem.readDirectory(aside);
      if (names.some((name) => name !== REWIND_MARK && name !== DROPPED_CHECKOUT)) return false;
      yield* fileSystem.remove(aside, { recursive: true, force: true }).pipe(retryIndexPublish);
      return true;
    });

    // What a rewind of this worktree left behind when the server stopped partway.
    const stoppedRewinds = Effect.fn("orchestrationV2.checkpointRollback.stoppedRewinds")(
      function* (worktreePath: string, request: string) {
        const parent = path.dirname(worktreePath);
        const names = yield* fileSystem
          .readDirectory(parent)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        const found: Array<{ readonly aside: string; readonly rerun: boolean }> = [];
        for (const name of names) {
          if (!name.startsWith(SET_ASIDE_PREFIX)) continue;
          const aside = path.join(parent, name);
          const mark = yield* fileSystem
            .readFileString(path.join(aside, REWIND_MARK))
            .pipe(Effect.orElseSucceed(() => ""));
          const end = mark.indexOf("\n");
          if (end === -1 || mark.slice(end + 1) !== worktreePath) continue;
          if (yield* fileSystem.exists(path.join(aside, SET_ASIDE_FOLDER))) {
            found.push({ aside, rerun: request !== "" && mark.slice(0, end) === request });
          } else yield* removeEmptied(aside).pipe(Effect.ignore({ log: true }));
        }
        return found;
      },
    );

    // Folders below `from` that hold a repository the new checkout cannot take over: its own Git
    // directory went with the lost checkout, or the checkout or checkpoint has files there itself.
    // Their files, edits included, cannot be told apart, so they are never merged.
    const findLostRepositories = Effect.fnUntraced(function* (
      from: string,
      to: string,
      tracked: ReadonlySet<string>,
    ) {
      const lost = new Map<string, { readonly empty: boolean }>();
      const pending = [{ from, to }];
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        const entries = yield* fileSystem.readDirectoryEntries(next.from);
        const git = entries.find((entry) => entry.name === ".git");
        if (git !== undefined && next.from !== from) {
          const below = `${path.relative(from, next.from).split(path.sep).join("/")}/`;
          let isLost =
            [...tracked].some((entry) => entry.toLowerCase().startsWith(below.toLowerCase())) ||
            (yield* fileSystem.readDirectory(next.to).pipe(
              Effect.map((names) => names.length > 0),
              // Anything but a missing folder, such as a file by that name, is in the way too.
              Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
            ));
          if (!isLost && git.type === "File") {
            const gitDir = /^gitdir: (.+?)\r?\n?$/.exec(
              yield* fileSystem.readFileString(path.join(next.from, ".git")),
            )?.[1];
            if (gitDir !== undefined) {
              // The file was written for the old location; a target inside the folder moved along.
              const target = path.resolve(next.to, gitDir);
              isLost =
                !(yield* fileSystem.exists(target)) &&
                !(yield* fileSystem.exists(path.join(from, path.relative(to, target))));
            }
          }
          if (isLost) {
            lost.set(next.from, { empty: git.type === "File" && entries.length === 1 });
            continue;
          }
        }
        for (const entry of entries) {
          if (entry.type !== "Directory" || entry.name === ".git") continue;
          pending.push({
            from: path.join(next.from, entry.name),
            to: path.join(next.to, entry.name),
          });
        }
      }
      return lost;
    });

    const isSameFile = Effect.fnUntraced(function* (source: string, target: string) {
      const [left, right] = [yield* fileSystem.lstat(source), yield* fileSystem.lstat(target)];
      if (left.type !== "File" || right.type !== "File" || left.size !== right.size) return false;
      return Buffer.from(yield* fileSystem.readFile(source)).equals(
        yield* fileSystem.readFile(target),
      );
    });

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there. False
    // when `from` still holds anything the restore cannot bring back: all but the files the
    // checkpoint has (`tracked`) by that exact name, and those the checkout has the same.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string, tracked: ReadonlySet<string>) {
        const lost = yield* findLostRepositories(from, to, tracked);
        // A folder around a lost repository is merged entry by entry instead of renamed.
        const around = new Set<string>();
        for (const folder of lost.keys()) {
          for (let up = path.dirname(folder); up !== from; up = path.dirname(up)) around.add(up);
        }
        const blocked: string[] = [];
        const pending = [{ from, to, missing: false }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const name of yield* fileSystem.readDirectory(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            const repository = lost.get(source);
            if (repository !== undefined) {
              if (!repository.empty) blocked.push(target);
              continue;
            }
            // Not exists, which follows links and so calls a broken one missing.
            const existing = yield* fileSystem.lstat(target).pipe(
              Effect.map((info) => info.type),
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(null),
              ),
            );
            if (existing === null) {
              if (around.has(source)) {
                pending.push({ from: source, to: target, missing: true });
                continue;
              }
              if (next.missing) yield* fileSystem.makeDirectory(next.to, { recursive: true });
              yield* fileSystem.rename(source, target);
              continue;
            }
            const isFolder = (yield* fileSystem.lstat(source)).type === "Directory";
            if (isFolder && existing === "Directory") {
              pending.push({ from: source, to: target, missing: false });
            } else if (
              isFolder ||
              existing === "Directory" ||
              (!tracked.has(path.relative(from, source).split(path.sep).join("/")) &&
                !(yield* isSameFile(source, target)))
            ) {
              blocked.push(target);
            }
          }
        }
        if (blocked.length > 0) {
          yield* Effect.logWarning("Edit from here kept files the new checkout has no room for", {
            setAside: from,
            entries: blocked,
          });
        }
        return blocked.length === 0;
      },
    );

    // Windows refuses to rename a folder that is a running process's working directory, as the
    // worktree is for the thread's provider. The provider session stops only then, and only if no
    // work would be lost; the rewind resumes it in the new checkout.
    const renameWorktree = Effect.fn("orchestrationV2.checkpointRollback.renameWorktree")(
      function* (input: {
        readonly from: string;
        readonly to: string;
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
      }) {
        const { threadId, providerSessionId } = input;
        const rename = fileSystem.rename(input.from, input.to).pipe(retryIndexPublish);
        const releaseSession = Effect.gen(function* () {
          if (!(yield* sessions.isLive(providerSessionId))) return false;
          const others = yield* sessions.otherWorkingThreads({ providerSessionId, threadId });
          if (others.length > 0) return false;
          return yield* sessions.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [],
            throughRunOrdinal: 0,
            keepIf: projections.getThreadShell(threadId).pipe(
              Effect.map(
                (shell) =>
                  shell === null ||
                  shell.activeRunId !== null ||
                  (shell.pendingBackgroundTasks?.length ?? 0) > 0,
              ),
              // An unreadable thread may still be working; never stop it unseen.
              Effect.orElseSucceed(() => true),
            ),
            reason: "manual_shutdown",
            detail: RELEASED_FOR_REWIND,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here could not release the provider session", {
              threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        yield* rename.pipe(
          Effect.catchIf(isInUse, (inUse) =>
            Effect.flatMap(releaseSession, (released) =>
              released
                ? // Windows can keep the folder held for a moment after the process exits.
                  rename.pipe(
                    Effect.retry({
                      while: isInUse,
                      times: 5,
                      schedule: Schedule.spaced("200 millis"),
                    }),
                  )
                : Effect.fail(inUse),
            ),
          ),
        );
      },
    );

    const attemptsInLostSessions = Effect.fn(
      "orchestrationV2.checkpointRollback.attemptsInLostSessions",
    )(function* (threadId: ThreadId, providerThread: OrchestrationV2ProviderThread) {
      const { contextHandoffs } = yield* projections.getThreadRecords(threadId, [
        "contextHandoffs",
      ]);
      const summaries = contextHandoffs.filter(isRecoverySummary);
      if (summaries.length === 0) return new Set<RunAttemptId>();
      const { runs, attempts } = yield* projections.getThreadRecords(threadId, [
        "runs",
        "attempts",
      ]);
      const ordinals = new Map(runs.map((run) => [run.id, run.ordinal]));
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      return new Set(
        attempts
          .filter((attempt) =>
            ranInLostSession(attempt, ordinals.get(attempt.runId) ?? 0, nativeId, summaries),
          )
          .map((attempt) => attempt.id),
      );
    });

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (
      input: Parameters<CheckpointRollbackServiceV2Shape["execute"]>[0],
      /** Set-aside folders that hold files of the worktree, kept current for a failure to name. */
      setAside: Set<string>,
    ) {
      const request = input.requestId ?? "";
      // Set-aside folders whose files this rewind puts into the checkout.
      const unfinished: string[] = [];
      // A leftover folder replaced by a new checkout, until the provider has rewound: any failure
      // before then puts the folder back.
      let replaced:
        | {
            readonly worktreePath: string;
            readonly aside: string;
            openedSession?: ProviderSessionId;
          }
        | undefined;
      const restoredHeads: Array<Parameters<typeof gitWorkflow.forgetWorktreeHead>[0]> = [];
      yield* Effect.addFinalizer(() => {
        if (replaced === undefined)
          return Effect.forEach(restoredHeads, gitWorkflow.forgetWorktreeHead, {
            discard: true,
          }).pipe(Effect.ignore({ log: true }));
        const { worktreePath, aside, openedSession } = replaced;
        const dropped = path.join(aside, DROPPED_CHECKOUT);
        return Effect.gen(function* () {
          if (openedSession !== undefined) {
            // It runs in the checkout about to go, and on Windows would hold the folder open.
            yield* sessions
              .detach({ providerSessionId: openedSession, threadId: input.threadId })
              .pipe(Effect.ignore({ log: true }));
          }
          // Renamed out of the way first: a folder still in use then stays whole.
          const checkedOut = yield* fileSystem.exists(worktreePath);
          if (checkedOut) {
            yield* fileSystem.rename(worktreePath, dropped).pipe(retryIndexPublish);
          }
          yield* fileSystem.rename(path.join(aside, SET_ASIDE_FOLDER), worktreePath).pipe(
            retryIndexPublish,
            Effect.tapError(() =>
              checkedOut
                ? fileSystem.rename(dropped, worktreePath).pipe(Effect.ignore({ log: true }))
                : Effect.void,
            ),
          );
          setAside.delete(aside);
          yield* removeEmptied(aside);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: aside,
              cause,
            }),
          ),
        );
      });
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      const { providerSessionId } = providerThread;
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      const handoffBoundary = intermediateBaseline || rewindHandoff !== undefined;
      if (
        (intermediateBaseline && restoreFiles) ||
        (handoffBoundary && rewindHandoff?.delivery?.status !== "inline")
      ) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      // Providers that cannot truncate already start a fresh session on every rewind.
      const lostAttemptIds =
        context.providerSession?.capabilities.checkpointing.providerCanRollbackConversation ===
        false
          ? new Set<RunAttemptId>()
          : yield* attemptsInLostSessions(input.threadId, providerThread);
      let targetSessionLost = false;
      const rollbackTarget: ProviderAdapter.ProviderAdapterV2RollbackTarget =
        targetOrdinal === 0 || handoffBoundary
          ? {
              type: "thread_start",
              checkpointId: checkpoint.id,
              appRunOrdinal: 0,
            }
          : yield* Effect.gen(function* () {
              const targetTurn =
                latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
                context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
              if (
                targetAttempt === undefined ||
                targetTurn === undefined ||
                targetTurn.providerThreadId !== providerThread.id
              ) {
                return yield* new CheckpointRollbackExecutionError({
                  reason: "provider-turn-unavailable",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                });
              }
              if (lostAttemptIds.has(targetAttempt.id)) {
                targetSessionLost = true;
                return {
                  type: "thread_start" as const,
                  checkpointId: checkpoint.id,
                  appRunOrdinal: 0 as const,
                };
              }
              const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
                providerThreadId: providerThread.id,
                providerTurnId: targetTurn.id,
                attemptId: targetAttempt.id,
              });
              const message =
                attempt === undefined
                  ? undefined
                  : yield* projections.getRunMessage(input.threadId, attempt.runId);
              return {
                type: "provider_turn" as const,
                checkpointId: checkpoint.id,
                appRunOrdinal: targetOrdinal,
                providerTurn: targetTurn,
                ...(message === undefined ? {} : { message }),
              };
            });

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      const recreateCheckout = Effect.fnUntraced(function* (checkout: {
        readonly cwd: string;
        readonly worktreePath: string;
        readonly branch: string;
      }) {
        const { cwd, worktreePath: checkoutPath, branch: refName } = checkout;
        // The restore that follows needs index.lock.
        const options = { refreshIndexBeforeReturning: true };
        const saved = yield* addSavedCheckout(gitWorkflow, checkout, options);
        if (saved !== null) {
          restoredHeads.push({ cwd, saved });
          return;
        }
        yield* gitWorkflow.pruneWorktrees({ cwd, path: checkoutPath, branch: refName });
        yield* gitWorkflow.createWorktree({ cwd, refName, path: checkoutPath }, options);
      });

      if (taskFolder !== null && branch != null) {
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: ({ repositoryPath, worktreePath: checkoutPath }) =>
            recreateCheckout({ cwd: repositoryPath, worktreePath: checkoutPath, branch }),
        });
      } else if (worktreePath != null && branch != null) {
        const project = yield* projects.get(context.thread.projectId);
        const repository = Option.getOrUndefined(project)?.workspaceRoot;
        const refusal = yield* checkoutRefusal(worktreePath, repository);
        if (refusal !== undefined) return yield* refusal;
        if (restoreFiles) {
          for (const { aside, rerun } of yield* stoppedRewinds(worktreePath, request)) {
            setAside.add(aside);
            if (rerun) unfinished.push(aside);
          }
        }
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          if (Option.isSome(project)) {
            const recreate = TaskFolders.makeWorktreeParent(worktreePath).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.andThen(
                recreateCheckout({ cwd: project.value.workspaceRoot, worktreePath, branch }),
              ),
            );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: SET_ASIDE_PREFIX,
                  });
                  yield* fileSystem
                    .writeFileString(path.join(aside, REWIND_MARK), `${request}\n${worktreePath}`)
                    .pipe(
                      Effect.andThen(
                        renameWorktree({
                          from: worktreePath,
                          to: path.join(aside, SET_ASIDE_FOLDER),
                          threadId: input.threadId,
                          providerSessionId,
                        }).pipe(
                          Effect.mapError((cause) =>
                            isInUse(cause)
                              ? new CheckpointRollbackExecutionError({
                                  reason: "workspace-in-use",
                                  threadId: input.threadId,
                                  providerThreadId: input.providerThreadId,
                                  checkpointId: input.checkpointId,
                                  cause,
                                })
                              : cause,
                          ),
                        ),
                      ),
                      Effect.tapError(() =>
                        removeEmptied(aside).pipe(Effect.ignore({ log: true })),
                      ),
                    );
                  setAside.add(aside);
                  // First, so that where two hold the same file, the newer one goes back.
                  unfinished.unshift(aside);
                  replaced = { worktreePath, aside };
                }),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const orphaned = new Set(
        yield* Effect.filter(repositories, (repository) =>
          isOrphanedCheckout(repository).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
        ),
      );
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const repositoryTargets = repositories.flatMap((repository) => {
        if (orphaned.has(repository)) return [];
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is. What a
      // run changed in an orphaned one is unknown.
      const unrestorable = repositories.filter(
        (repository) =>
          orphaned.has(repository) ||
          (!repositoryTargets.some((target) => target.scope.id === repository.id) &&
            recorded.some(
              (candidate) =>
                candidate.scopeId === repository.id &&
                candidate.ordinalWithinScope > targetOrdinal &&
                candidate.status !== "stale" &&
                (candidate.status === "ready" || candidate.runId !== null),
            )),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();
      const restoreScopes = [scope, ...repositories];
      const preflight = restoreFiles
        ? yield* checkpoints.checkRestorable(restoreTargets, restoreScopes)
        : undefined;

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      if (replaced !== undefined) replaced.openedSession = providerThread.providerSessionId;

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null ||
            (!rolledBackAttemptIds.has(turn.runAttemptId) &&
              // The current session never ran these, so its rewind must not look for them.
              !lostAttemptIds.has(turn.runAttemptId))),
      );

      // A first prompt stopped before the provider started, or an earlier rewind past a lost session,
      // left no native conversation to rewind.
      const noNativeConversation =
        providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;
      const nothingToDiscard = runsToRollback.length === 0;
      // Work an earlier rewind to this point left running could overwrite the restored files.
      const endsKeptWork =
        nothingToDiscard && restoreFiles && providerThread.rollbackKeptBackgroundWork === true;
      const snapshot =
        (nothingToDiscard && !endsKeptWork) || noNativeConversation
          ? { providerThread }
          : yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
              runtimePolicy: resolvedRuntimePolicy,
              restoreFiles,
            });
      // The conversation has changed, so the new checkout stays from here on.
      replaced = undefined;
      const emptied: string[] = [];
      if (worktreePath !== null) {
        // Unlisted, every file that meets another counts as one the restore cannot bring back.
        const tracked =
          unfinished.length === 0
            ? new Set<string>()
            : yield* checkpoints.listCheckpointPaths({ scope, checkpoint }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Edit from here could not list its checkpoint's files", {
                    worktreePath,
                    cause,
                  }).pipe(Effect.as(new Set<string>())),
                ),
              );
        for (const aside of unfinished) {
          // The restore below resets tracked and untracked files, so ignored ones such as
          // .env.local survive as in any file rewind.
          const merged = yield* moveMissingEntries(
            path.join(aside, SET_ASIDE_FOLDER),
            worktreePath,
            tracked,
          ).pipe(
            Effect.uninterruptible,
            Effect.catchCause((cause) =>
              Effect.logWarning("Edit from here left a worktree folder set aside", {
                worktreePath,
                setAside: aside,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
          if (merged) emptied.push(aside);
          else {
            // A rerun must not move what stays here into a checkout the restore has since changed.
            yield* fileSystem
              .writeFileString(path.join(aside, REWIND_MARK), `\n${worktreePath}`)
              .pipe(Effect.ignore({ log: true }));
          }
        }
      }
      const unrestored = unrestorable.map(
        (repository) => repository.label ?? path.basename(repository.cwd),
      );
      let untrackedFilesKept = 0;
      if (restoreFiles) {
        yield* checkpoints
          .restore({
            targets: restoreTargets,
            scopes: restoreScopes,
            ...(preflight === undefined ? {} : { preflight }),
            onUntrackedKept: (count) => {
              untrackedFilesKept += count;
            },
            onSubmoduleLeft: (cwd) => {
              const relative = path.relative(scope.cwd, cwd);
              // One in a linked repository elsewhere: its path would name folders outside this one.
              const outside = relative === "" || /^\.\.(?:[\\/]|$)/.test(relative);
              unrestored.push(
                outside || path.isAbsolute(relative)
                  ? path.basename(cwd)
                  : relative.split(path.sep).join("/"),
              );
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new CheckpointRollbackExecutionError({
                  reason: "unexpected-failure",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                  conversationRewound: runsToRollback.length > 0 && !noNativeConversation,
                  cause,
                }),
            ),
          );
      }
      // Only now: until the restore succeeds, these hold the only copy of edits to tracked files.
      for (const aside of emptied) {
        yield* fileSystem.remove(aside, { recursive: true, force: true }).pipe(
          retryIndexPublish,
          Effect.andThen(Effect.sync(() => setAside.delete(aside))),
          Effect.catch((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: aside,
              cause,
            }),
          ),
        );
      }
      const discardedRunIds = new Set(runsToRollback.map((run) => run.id));
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const latest = yield* projections.getCheckpointRollbackContext(input.threadId, input);
          // A message sent and stopped while this ran is also terminal past the target. It stays.
          const laterRunIds = new Set(
            latest.runsToRollback
              .filter((run) => !discardedRunIds.has(run.id))
              .map((run) => run.id),
          );
          const freshContext = {
            ...latest,
            runsToRollback: latest.runsToRollback.filter((run) => !laterRunIds.has(run.id)),
            staleCheckpoints: latest.staleCheckpoints.filter(
              (stale) => stale.runId === null || !laterRunIds.has(stale.runId),
            ),
          };
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId ||
            freshContext.providerThread.providerInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // Each thread event replaces the whole row, so a later one builds on the earlier.
          let thread = freshContext.thread;
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && (unrestored.length > 0 || untrackedFilesKept > 0)) {
            thread = {
              ...thread,
              rollbackUnrestored: {
                requestId: input.requestId,
                repositories: unrestored,
                ...(untrackedFilesKept === 0 ? {} : { untrackedFilesKept }),
              },
              updatedAt: now,
            };
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: thread,
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                // The next turn opens a fresh session with a summary of the kept turns.
                ...(targetSessionLost
                  ? {
                      nativeThreadRef: null,
                      nativeConversationHeadRef: null,
                      firstRunOrdinal: providerThread.firstRunOrdinal,
                      status: "not_loaded" as const,
                    }
                  : {}),
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: providerThread.id,
                createdAt: providerThread.createdAt,
                ...(providerThread.compactedFromNativeIds === undefined
                  ? {}
                  : { compactedFromNativeIds: providerThread.compactedFromNativeIds }),
                ...(handoffBoundary ? { firstRunOrdinal: providerThread.firstRunOrdinal } : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          // A steer a discarded run never read waits as a run of its own. It belongs to the discarded
          // turn, unlike messages the user queued.
          const { runs: queuedRuns } = yield* projections.getThreadRecords(
            input.threadId,
            ["runs"],
            { runStatuses: ["queued"] },
          );
          const followUps = queuedRuns.filter(
            (run) =>
              run.status === "queued" &&
              run.steerFollowUpOfRunId !== undefined &&
              discardedRunIds.has(run.steerFollowUpOfRunId),
          );
          if (followUps.length > 0) {
            const records = yield* projections.getThreadRecords(
              input.threadId,
              ["messages", "nodes", "attempts"],
              {
                messageIds: followUps.map((run) => run.userMessageId),
                messageRoles: ["user"],
                nodeIds: followUps.flatMap((run) => run.rootNodeId ?? []),
                attemptIds: followUps.flatMap((run) => run.activeAttemptId ?? []),
              },
            );
            const threadBefore = thread;
            for (const run of followUps) {
              const message = records.messages.find(({ id }) => id === run.userMessageId);
              if (message === undefined || !isSentToTurn(message)) continue;
              for (const event of queuedRunCancellationEvents(records, run, now)) {
                events.push(yield* makeEvent(event));
              }
              const guest = message.context?.guest;
              if (guest !== undefined) thread = guestShareAfterCancelledSend(thread, guest, now);
            }
            if (thread !== threadBefore) {
              events.push(
                yield* makeEvent({
                  type: "thread.guest-share-updated",
                  threadId: input.threadId,
                  providerInstanceId: thread.providerInstanceId,
                  occurredAt: now,
                  payload: thread,
                }),
              );
            }
          }
          // On the last turn that stays: an item of no run sorts before the first one, where a
          // client that has not loaded the whole history drops it.
          const lastRunId =
            checkpoint.runId !== null && !discardedRunIds.has(checkpoint.runId)
              ? checkpoint.runId
              : null;
          for (const aside of setAside) {
            events.push(
              yield* makeEvent({
                type: "turn-item.updated",
                threadId: input.threadId,
                ...(lastRunId === null ? {} : { runId: lastRunId }),
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`turn-item:${input.threadId}:${path.basename(aside)}`),
                  threadId: input.threadId,
                  runId: lastRunId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "completed",
                  title: "Files kept outside the worktree",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "system_notice",
                  message: worktreeSetAsideMessage(aside),
                },
              }),
            );
          }
          yield* eventSink.write({ events });
          return freshContext;
        }),
      );
      if (committed === null) return;
      // Reported, so the next rewind leaves them alone.
      for (const aside of setAside) {
        yield* fileSystem
          .remove(path.join(aside, REWIND_MARK), { force: true })
          .pipe(Effect.ignore({ log: true }));
      }

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      if (staleScopeCheckpoints.length > 0) {
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Edit from here kept stale checkpoint refs", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
      yield* checkpoints.discardRepositorySnapshots({
        rootScope: scope,
        thread: committed.thread,
        ordinals: committed.runsToRollback.map((run) => run.ordinal),
      });
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(function* (input) {
        const setAside = new Set<string>();
        return yield* Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input, setAside);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input, setAside));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        }).pipe(
          Effect.mapError((cause) => {
            const known = isCheckpointRollbackExecutionError(cause) ? cause : undefined;
            if (known !== undefined && setAside.size === 0) return known;
            const underlying = known === undefined ? cause : known.cause;
            return new CheckpointRollbackExecutionError({
              reason: known?.reason ?? "unexpected-failure",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
              ...(setAside.size === 0 ? {} : { setAside: [...setAside] }),
              ...(underlying === undefined ? {} : { cause: underlying }),
              ...(known?.conversationRewound === true ? { conversationRewound: true } : {}),
            });
          }),
        );
      }),
    });
  }),
);
