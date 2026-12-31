import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
  linkOriginIsFenced,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionRestoreError,
  AgentSessionScanError,
  AgentSessionSource,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type AgentSessionImportInput,
  type AgentSessionDeletedThread,
  type AgentSessionImportResult,
  type AgentSessionImportSource,
  type AgentSessionListDeletedResult,
  type AgentSessionRestoreInput,
  type AgentSessionRestoreResult,
  type AgentSessionScanResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const sourceThreadId = (
  source: Pick<AgentSessionImportSource, "providerInstanceId" | "providerSessionId">,
) => ThreadId.make(`import:${source.providerInstanceId}:${source.providerSessionId}`);

type ImportableSession = Extract<
  AgentSessionScanner.AgentSessionRecentThread,
  { readonly _tag: "Importable" }
>;

type ImportOutcome = "imported" | "existing" | "thread-diverged" | "failed";
type ImportSkipReason =
  | AgentSessionScanner.AgentSessionSkipReason
  | Exclude<ImportOutcome, "imported" | "existing">;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

class NativeHistoryUnsupportedError extends Schema.TaggedError<NativeHistoryUnsupportedError>()(
  "NativeHistoryUnsupportedError",
  { threadId: ThreadId },
) {}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

const importedTitle = (title: string) => (title.trim() === "" ? "Untitled thread" : title);

const messageEvents = (input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistory.ImportedHistoryMessage;
}) => ImportedHistory.importedMessageEvents({ prefix: IMPORT_EVENT_PREFIX, ...input });

const importedContextUsage = (thread: AgentSessionScanner.AgentSessionThread) =>
  thread.contextTokens === null ? null : { usedTokens: thread.contextTokens };

const providerThreadEvent = (
  threadId: ThreadId,
  payload: OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${payload.id}`),
  type: "provider-thread.updated",
  threadId,
  driver: payload.driver,
  providerInstanceId: payload.providerInstanceId,
  occurredAt: payload.updatedAt,
  payload,
});

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;

  const readProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* projects.getById(projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
  });
  type Project = Effect.Success<ReturnType<typeof readProject>>;

  // Imports run in full access, except under a policy ceiling: then in the project's default,
  // which the policy keeps under it, so imported threads never sit above the ceiling.
  const importRuntimeMode = (project: Project) =>
    ceiling === undefined
      ? Effect.succeed(DEFAULT_RUNTIME_MODE)
      : settingsService.getSettings.pipe(
          Effect.mapError(
            (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
          ),
          Effect.map((settings) => {
            const mode = resolveProjectSettings(settings, project.id, project).settings
              .defaultRuntimeMode;
            return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
          }),
        );

  const readCompletedSources = Effect.fnUntraced(function* (projectId: ProjectId) {
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    return (yield* Effect.forEach(runtimeRows, (runtime) => {
      const imported = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(Option.flatMapNullishOr((payload) => payload.importedTranscripts));
      if (Option.isNone(imported) || imported.value.length === 0) return Effect.succeed([]);
      return orchestrator.getThreadRecords(runtime.threadId, []).pipe(
        Effect.map(({ thread }) => (thread.projectId === projectId ? imported.value : [])),
        Effect.catch((cause) =>
          isProjectionStoreThreadNotFoundError(cause.cause)
            ? Effect.succeed([])
            : Effect.fail(new AgentSessionScanError({ operation: "read-projects", cause })),
        ),
      );
    })).flat();
  });

  const importedSession = Effect.fnUntraced(function* (
    session: ImportableSession,
    project: Project,
    runtimeMode: OrchestrationV2AppThread["runtimeMode"],
  ) {
    const { source, thread } = session;
    if (
      thread.source === "claudeAgent" &&
      !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
    ) {
      return yield* new AgentSessionUnresumableSessionError({
        source: thread.source,
        providerSessionId: thread.providerSessionId,
      });
    }
    const threadId = sourceThreadId(source);
    const driver = ProviderDriverKind.make(thread.source);
    // Pi resumes by session file path; its session UUID only names the thread.
    const nativeThreadId = thread.source === "pi" ? source.filePath : thread.providerSessionId;
    const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
    const providerThreadId = idAllocator.derive.providerThread({
      driver,
      providerInstanceId: thread.providerInstanceId,
      nativeThreadId,
    });
    const createdAt = dateTime(thread.createdAt);
    const updatedAt = dateTime(thread.updatedAt);
    const appThread: OrchestrationV2AppThread = {
      createdBy: "system",
      creationSource: "server",
      id: threadId,
      projectId: project.id,
      title: importedTitle(thread.title),
      providerInstanceId: thread.providerInstanceId,
      modelSelection: { instanceId: thread.providerInstanceId, model },
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: session.worktree?.branch ?? null,
      worktreePath: session.worktree?.path ?? null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: providerThreadId,
      historyOrigin: "v1_import",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt,
      updatedAt,
      archivedAt: null,
      settledOverride: "settled",
      settledAt: updatedAt,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId: thread.providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver,
        nativeId: nativeThreadId,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: importedContextUsage(thread),
      pendingBackgroundTasks: [],
      createdAt,
      updatedAt,
    };

    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
        type: "thread.created",
        threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: createdAt,
        payload: appThread,
      },
      ...(thread.omittedMessageCount > 0
        ? [
            historyTruncatedEvent({
              threadId,
              at: createdAt,
              omittedMessageCount: thread.omittedMessageCount,
            }),
          ]
        : []),
      ...thread.messages.flatMap((message, index) => messageEvents({ threadId, index, message })),
      providerThreadEvent(threadId, providerThread),
    ];
    return {
      threadId,
      providerThread,
      events,
      runtime: {
        threadId,
        providerName: driver,
        providerInstanceId: thread.providerInstanceId,
        adapterKey: driver,
        runtimeMode,
        status: "stopped" as const,
        lastSeenAt: thread.updatedAt,
        resumeCursor:
          thread.source === "claudeAgent"
            ? { threadId, resume: thread.providerSessionId }
            : { threadId: nativeThreadId },
        runtimePayload: { cwd: session.worktree?.path ?? project.workspaceRoot },
      },
    };
  });

  const scanError = (cause: unknown) =>
    new AgentSessionScanError({ operation: "read-projects", cause });
  const deletedThreads = projections.getDeletedImportedThreads.pipe(Effect.mapError(scanError));

  type DeletedThread = Effect.Success<typeof deletedThreads>[number];

  // The scan drops sessions whose folder is gone, as it cannot tell their project.
  const isWorktreeMissing = ({ worktreePath }: DeletedThread) =>
    worktreePath === null
      ? Effect.succeed(false)
      : fileSystem.exists(worktreePath).pipe(
          Effect.map((exists) => !exists),
          Effect.orElseSucceed(() => false),
        );

  /** Those of the project's deleted imports whose transcripts the scan still finds. */
  const restorableSessions = (project: Project, threads: ReadonlyArray<DeletedThread>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const deleted = new Set(threads.map(({ threadId }) => threadId));
        if (deleted.size === 0) return Stream.empty;
        const recordedFiles = new Set(
          (yield* readCompletedSources(project.id)).flatMap((source) =>
            deleted.has(sourceThreadId(source))
              ? [`${source.providerInstanceId}\0${source.filePath}`]
              : [],
          ),
        );
        return scanner
          .recentThreads(
            project.workspaceRoot,
            [],
            ({ providerInstanceId, sessionId, filePath }) =>
              sessionId === undefined ||
              deleted.has(sourceThreadId({ providerInstanceId, providerSessionId: sessionId })) ||
              recordedFiles.has(`${providerInstanceId}\0${filePath}`),
          )
          .pipe(
            Stream.filter(
              (session): session is ImportableSession =>
                session._tag === "Importable" && deleted.has(sourceThreadId(session.source)),
            ),
          );
      }),
    );

  const countDeletedThreads = Effect.fn("AgentSessionImporter.countDeletedThreads")(function* (
    scan: AgentSessionScanResult,
  ) {
    const counts = new Map<ProjectId, number>();
    for (const { projectId } of yield* deletedThreads) {
      counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    }
    return {
      ...scan,
      candidates: scan.candidates.map((candidate) => ({
        ...candidate,
        deletedThreadCount:
          candidate.projectId === undefined ? 0 : (counts.get(candidate.projectId) ?? 0),
      })),
    } satisfies AgentSessionScanResult;
  });

  const listDeletedThreads = Effect.fn("AgentSessionImporter.listDeletedThreads")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* readProject(projectId);
    const deleted = (yield* deletedThreads).filter((thread) => thread.projectId === project.id);
    const threads = yield* restorableSessions(project, deleted).pipe(
      Stream.map(({ source, thread }): AgentSessionDeletedThread => ({
        threadId: sourceThreadId(source),
        provider: thread.source,
        title: importedTitle(thread.title),
        updatedAt: thread.updatedAt,
      })),
      Stream.runCollect,
    );
    const found = new Set(threads.map(({ threadId }) => threadId));
    const missing = yield* Effect.filter(
      deleted.filter(({ threadId }) => !found.has(threadId)),
      isWorktreeMissing,
    );
    return {
      threads,
      ...(missing.length > 0 ? { worktreeMissingCount: missing.length } : {}),
    } satisfies AgentSessionListDeletedResult;
  });

  /** Brings back one deleted import, as its transcript alone. Importing never does. */
  const restoreDeletedThread = Effect.fn("AgentSessionImporter.restoreDeletedThread")(function* (
    input: AgentSessionRestoreInput,
  ) {
    const { threadId } = input;
    const refuse = (reason: AgentSessionRestoreError["reason"]) =>
      new AgentSessionRestoreError({ threadId, reason });
    const project = yield* readProject(input.projectId);
    const readDeleted = deletedThreads.pipe(
      Effect.map((threads) =>
        threads.find((thread) => thread.threadId === threadId && thread.projectId === project.id),
      ),
    );
    const deleted = yield* readDeleted;
    if (deleted === undefined) return yield* refuse("not-deleted");
    const found = yield* restorableSessions(project, [deleted]).pipe(Stream.runHead);
    if (Option.isNone(found)) {
      return yield* refuse(
        (yield* isWorktreeMissing(deleted)) ? "worktree-missing" : "transcript-missing",
      );
    }
    const session = yield* importedSession(
      found.value,
      project,
      yield* importRuntimeMode(project),
    ).pipe(Effect.mapError(() => refuse("transcript-missing")));
    // The deletion keeps the first import's creation event, and its id with it.
    const events = yield* Effect.forEach(session.events, (event) =>
      Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({ ...event, id })),
    ).pipe(Effect.mapError(scanError));
    yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        if ((yield* readDeleted) === undefined) return yield* refuse("not-deleted");
        const written = yield* maintenance
          .replaceDeletedThread(threadId, {
            clearSnapshots: (recorded) =>
              checkpoints.clearThreadSnapshots({
                thread: {
                  id: threadId,
                  projectId: project.id,
                  worktreePath: found.value.worktree?.path ?? null,
                },
                workspaceRoot: project.workspaceRoot,
                recorded,
              }),
            write: eventSink.write({
              unlessNativeThreadOwned: session.providerThread,
              // The project can be deleted while the transcript is read.
              onlyIf: projectStore.get(project.id).pipe(
                Effect.map(Option.isSome),
                Effect.orElseSucceed(() => false),
              ),
              events,
            }),
          })
          .pipe(Effect.mapError(scanError));
        if (Option.isNone(written)) return yield* refuse("still-deleting");
        if (written.value.length === 0) {
          yield* readProject(project.id);
          return yield* refuse("in-use");
        }
        yield* runtimes
          .upsert(session.runtime)
          .pipe(
            Effect.andThen(
              runtimes.recordImportedTranscript({ threadId, source: found.value.source }),
            ),
            Effect.mapError(scanError),
          );
      }),
    );
    return { threadId } satisfies AgentSessionRestoreResult;
  });

  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* readProject(input.projectId);
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    const runtimeMode = yield* importRuntimeMode(project);
    const completedSources = yield* readCompletedSources(input.projectId);
    const outcomes = scanner.recentThreads(project.workspaceRoot, completedSources);
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;
    const skipped = new Map<ImportSkipReason, number>();
    const skip = (reason: ImportSkipReason) => {
      skippedCount += 1;
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    };

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "Skipped") {
          skip(outcome.reason);
          return;
        }
        const source = outcome.source;
        const threadId = sourceThreadId(source);
        if (outcome._tag === "AlreadyImported") {
          importedThreadIds.add(threadId);
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
          }
          return;
        }

        const imported: ImportOutcome = yield* Effect.gen(function* () {
          const thread = outcome.thread;
          const session = yield* importedSession(outcome, project, runtimeMode);
          const persistRuntime = runtimes.upsert(session.runtime, { onConflict: "ignore" });
          const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
          if (Option.isSome(existing)) {
            if (existing.value.thread.projectId !== input.projectId) {
              return yield* new AgentSessionThreadProjectConflictError({
                threadId,
                expectedProjectId: input.projectId,
                actualProjectId: existing.value.thread.projectId,
              });
            }
            if (existing.value.thread.historyOrigin !== "v1_import") {
              return yield* new AgentSessionThreadModifiedError({ threadId });
            }
            // A transcript can change after the import. Record it only once the thread holds
            // exactly its messages.
            const current = yield* threadCommands.withLock(
              threadId,
              Effect.gen(function* () {
                const records = yield* orchestrator.getThreadRecords(threadId, [
                  "messages",
                  "runs",
                  "turnItems",
                  "providerThreads",
                ]);
                if (
                  records.thread.deletedAt !== null ||
                  records.thread.historyOrigin !== "v1_import"
                ) {
                  return "thread-diverged" as const;
                }
                const stored = records.messages;
                // Threads continued in V1 have no runs either, but hold items of other origins.
                const holdsOnlyImport =
                  records.runs.length === 0 &&
                  records.turnItems.every((item) => item.id.startsWith(IMPORT_EVENT_PREFIX));
                // Messages are read back by time, so a slot left with an older message's time
                // moves. Only a thread this import may rewrite can have its times put right.
                const isStoredAs = (
                  message: (typeof stored)[number] | undefined,
                  wanted: (typeof thread.messages)[number] | undefined,
                ) =>
                  message !== undefined &&
                  wanted !== undefined &&
                  message.role === wanted.role &&
                  message.text === wanted.text &&
                  (!holdsOnlyImport ||
                    DateTime.Equivalence(message.createdAt, dateTime(wanted.createdAt)));
                const holdsTranscript =
                  stored.length === thread.messages.length &&
                  stored.every((message, index) => isStoredAs(message, thread.messages[index]));
                // Import event ids name a message slot, and a slot's later revisions need their own.
                const writeRevision = Effect.fnUntraced(function* (
                  events: ReadonlyArray<OrchestrationV2DomainEvent>,
                ) {
                  if (events.length === 0) return;
                  yield* eventSink.write({
                    events: yield* Effect.forEach(events, (event) =>
                      Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                        ...event,
                        id,
                      })),
                    ),
                  });
                });
                // Turns run here measure the context themselves.
                const contextUsage = records.providerThreads
                  .filter(
                    (providerThread) =>
                      holdsOnlyImport &&
                      providerThread.id === records.thread.activeProviderThreadId &&
                      (providerThread.contextUsage?.usedTokens ?? null) !== thread.contextTokens,
                  )
                  .map((providerThread) =>
                    providerThreadEvent(threadId, {
                      ...providerThread,
                      contextUsage: importedContextUsage(thread),
                      updatedAt: dateTime(thread.updatedAt),
                    }),
                  );
                if (holdsTranscript) {
                  yield* writeRevision(contextUsage);
                } else {
                  if (!holdsOnlyImport || stored.length > thread.messages.length) {
                    // Turns run here shift positions against a capped transcript window, so only
                    // messages the thread lacks in that order count as skipped.
                    let matched = 0;
                    for (const { role, text } of stored) {
                      const next = thread.messages[matched];
                      if (next?.role === role && next.text === text) matched += 1;
                    }
                    return matched === thread.messages.length
                      ? ("existing" as const)
                      : ("thread-diverged" as const);
                  }
                  const storedById = new Map(stored.map((message) => [message.id, message]));
                  const changed = thread.messages.flatMap((message, index) => {
                    const events = messageEvents({ threadId, index, message });
                    const isStored = events.some(
                      (event) =>
                        event.type === "message.updated" &&
                        isStoredAs(storedById.get(event.payload.id), message),
                    );
                    return isStored ? [] : events;
                  });
                  yield* writeRevision([
                    ...(thread.omittedMessageCount > 0
                      ? [
                          historyTruncatedEvent({
                            threadId,
                            at: records.thread.createdAt,
                            omittedMessageCount: thread.omittedMessageCount,
                          }),
                        ]
                      : []),
                    ...changed,
                    ...contextUsage,
                  ]);
                }
                yield* persistRuntime;
                yield* runtimes.recordImportedTranscript({ threadId, source });
                return "recorded" as const;
              }),
            );
            if (current !== "recorded") return current;
            importedThreadIds.add(threadId);
            return "existing" as const;
          }

          const committed = yield* eventSink.write({
            unlessNativeThreadOwned: session.providerThread,
            events: session.events,
          });
          if (committed.length === 0) return "existing" as const;
          yield* persistRuntime;
          yield* runtimes.recordImportedTranscript({ threadId, source });
          return "imported" as const;
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not import an agent session", {
              provider: outcome.thread.source,
              sessionId: outcome.thread.providerSessionId,
              cause,
            }).pipe(Effect.as("failed" as const)),
          ),
        );
        if (imported === "imported") {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else if (imported !== "existing") {
          skip(imported);
        }
      }),
    );
    if (skippedCount > 0) {
      yield* Effect.logWarning("Skipped agent sessions during import", {
        projectId: input.projectId,
        skipped: Object.fromEntries(skipped),
      });
    }

    return { importedCount, skippedCount } satisfies AgentSessionImportResult;
  });

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        records.thread.deletedAt === null &&
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
          ...(thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)
            ? { withholdProjectConfig: true as const }
            : {}),
        },
        initialNativeThreadId: nativeThreadId,
        requireExistingSession: true,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (session) {
            // A resume-only session returns an empty snapshot even when it has a transcript.
            if (!session.providerSession.capabilities.threads.canReadThreadSnapshot)
              return yield* new NativeHistoryUnsupportedError({ threadId: input.threadId });
            return yield* session.readThreadSnapshot({ providerThread });
          }),
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return {
    importRecentAgentThreads,
    importNativeHistory,
    countDeletedThreads,
    listDeletedThreads,
    restoreDeletedThread,
  };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
