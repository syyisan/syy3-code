// @effect-diagnostics nodeBuiltinImport:off - Attachment copies need reflinks and file identities.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type ChatAttachment,
  CommandId,
  EventId,
  isListedThreadLineage,
  isRuntimeModeAbove,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { formatDatabaseBytes } from "../persistence/DatabaseMaintenance.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { freeBytesOf, type HistorySource } from "./HistorySource.ts";

const EVENT_PREFIX = "history-import:v1";
const MESSAGE_PAGE_SIZE = 50;

export const SKIP_REASONS = {
  present: "already here",
  deletedHere: "deleted here since",
  deletedThere: "deleted in the source",
  nested: "subagent, side chat or workflow step",
  empty: "no messages",
  otherProject: "in another project",
  missingFolder: "project folder not found",
  noProject: "project could not be added",
  unreadable: "could not be read",
} as const;
export type SkipReason = keyof typeof SKIP_REASONS;

export interface SkippedThread {
  readonly threadId: string;
  readonly title: string;
  readonly reason: SkipReason;
  readonly detail?: string;
}

export interface PlannedThread {
  readonly sourceId: ThreadId;
  readonly title: string;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
}

export interface HistoryImportPlan {
  readonly threads: ReadonlyArray<PlannedThread>;
  readonly skipped: ReadonlyArray<SkippedThread>;
  readonly newProjects: ReadonlyArray<string>;
  readonly messageCount: number;
  readonly textBytes: number;
  readonly attachmentCount: number;
  readonly attachmentBytes: number;
  readonly missingAttachmentCount: number;
}

export interface HistoryImportResult {
  readonly importedThreadCount: number;
  readonly importedMessageCount: number;
  readonly copiedAttachmentCount: number;
  readonly missingAttachmentCount: number;
  readonly createdProjects: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<SkippedThread>;
}

export class HistoryImportSpaceError extends Schema.TaggedError<HistoryImportSpaceError>()(
  "HistoryImportSpaceError",
  { neededBytes: Schema.Number, freeBytes: Schema.Number, directory: Schema.String },
) {
  override get message(): string {
    return `The import needs ${formatDatabaseBytes(this.neededBytes)} of free disk space in ${this.directory}, and ${formatDatabaseBytes(this.freeBytes)} is free. Nothing was imported.`;
  }
}

/** Writing stopped partway. Every thread is written whole or not at all, so a rerun continues. */
export class HistoryImportWriteError extends Schema.TaggedError<HistoryImportWriteError>()(
  "HistoryImportWriteError",
  { importedThreadCount: Schema.Number, title: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    const cause = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not write "${this.title}", after importing ${this.importedThreadCount} threads. Run the same command again to continue.${cause}`;
  }
}

/** One source thread failed to read; the others can still be imported. */
class SourceReadError extends Schema.TaggedError<SourceReadError>()("SourceReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

const isSourceReadError = Schema.is(SourceReadError);

export type SourceStores = Context.Context<
  | ProjectionStore.ProjectionStoreV2
  | LegacyV1ThreadImporter.LegacyV1ThreadImporter
  | SqlClient.SqlClient
>;

/** The same for every import of a thread, whichever copy of the source database it came from. */
export const importedThreadId = (sourceId: string) =>
  ThreadId.make(
    `thread:history-import:${NodeCrypto.createHash("sha256").update(sourceId).digest("hex").slice(0, 32)}`,
  );

interface SourceThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly deleted: number;
  readonly project_title: string | null;
  readonly workspace_root: string | null;
}

interface SourceMessage extends ImportedHistory.ImportedHistoryMessage {
  readonly attachments: ReadonlyArray<ChatAttachment>;
}

const messageOf = (item: OrchestrationV2TurnItem): SourceMessage | undefined => {
  const createdAt = DateTime.formatIso(item.startedAt ?? item.completedAt ?? item.updatedAt);
  switch (item.type) {
    case "user_message":
      return {
        role: "user",
        text: item.text,
        createdAt,
        createdBy: item.createdBy,
        attachments: item.attachments,
        ...(item.context === undefined ? {} : { context: item.context }),
      };
    case "assistant_message":
      return { role: "assistant", text: item.text, createdAt, attachments: item.attachments ?? [] };
    // A plan is an answer the user read; its approval state does not come along.
    case "proposed_plan":
      return { role: "assistant", text: item.markdown, createdAt, attachments: [] };
    default:
      return undefined;
  }
};

const openSource = (context: SourceStores) => {
  const sql = Context.get(context, SqlClient.SqlClient);
  const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
  const legacy = Context.get(context, LegacyV1ThreadImporter.LegacyV1ThreadImporter);
  const readError = Effect.mapError((cause: unknown) => new SourceReadError({ cause }));

  return {
    threads: sql<SourceThreadRow>`
      SELECT thread.thread_id, thread.title, thread.deleted_at IS NOT NULL AS deleted,
        project.title AS project_title, project.workspace_root
      FROM orchestration_v2_projection_threads AS thread
      LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
      ORDER BY thread.created_at, thread.thread_id
    `,
    thread: (threadId: ThreadId) => projections.getThread(threadId).pipe(readError),
    /** Hands the thread's visible messages over a page at a time, oldest first. */
    eachPage: Effect.fn("HistoryImport.eachPage")(function* <E, R>(
      threadId: ThreadId,
      use: (messages: ReadonlyArray<SourceMessage>) => Effect.Effect<void, E, R>,
    ) {
      yield* legacy.ensureTranscript(threadId).pipe(readError);
      for (let afterPosition = -1; ;) {
        const { items, hasMore } = yield* projections
          .getTimelinePage(threadId, { afterPosition, limit: MESSAGE_PAGE_SIZE, view: "messages" })
          .pipe(readError);
        const runIds = [...new Set(items.flatMap(({ item }) => item.runId ?? []))];
        // A queued message was never sent, and the import does not carry the queue.
        const queued = new Set(
          runIds.length === 0
            ? []
            : (yield* sql<{ readonly run_id: string }>`
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE run_id IN ${sql.in(runIds)} AND status = 'queued'
              `.pipe(readError)).map((row) => RunId.make(row.run_id)),
        );
        yield* use(
          items.flatMap(({ item }) => {
            if (item.runId !== null && queued.has(item.runId)) return [];
            if (item.type === "user_message" && item.status === "pending") return [];
            const message = messageOf(item);
            return message === undefined ||
              (message.text.trim() === "" && message.attachments.length === 0)
              ? []
              : [message];
          }),
        );
        const last = items.at(-1);
        if (!hasMore || last === undefined) return;
        afterPosition = last.position;
      }
    }),
  };
};

/** Which of a source thread and its import this database holds, tombstones included. */
const makeFindHere = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const known = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('orchestration_v2_projection_threads', 'projection_threads')
    `).map((row) => row.name),
  );
  return Effect.fn("HistoryImport.findHere")(function* (sourceId: ThreadId) {
    const ids = [sourceId, importedThreadId(sourceId)];
    // A V1 thread the server has yet to bring over is only in the older table.
    const rows = yield* Effect.forEach(
      [...known],
      (table) =>
        sql<{ readonly deleted: number }>`
        SELECT deleted_at IS NOT NULL AS deleted FROM ${sql(table)}
        WHERE thread_id IN ${sql.in(ids)}
      `,
    );
    const found = rows.flat();
    if (found.length === 0) return undefined;
    return found.some((row) => row.deleted === 1) ? "deletedHere" : "present";
  });
});

const readProjectRoots = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const table = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projection_projects'
  `;
  if (table.length === 0) return new Map<string, ProjectId>();
  const rows = yield* sql<{ readonly project_id: string; readonly workspace_root: string }>`
    SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL
  `;
  return new Map(
    rows.map((row) => [projectKey(row.workspace_root), ProjectId.make(row.project_id)]),
  );
});

const isDirectory = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const fileSize = (path: string | null) => {
  if (path === null) return undefined;
  const info = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() === true ? info.size : undefined;
};

interface SourceFile {
  readonly path: string;
  readonly size: number;
}

/** A file directly in the source's attachments folder that this user can copy. */
const sourceFile = (attachmentsDir: string, path: string): SourceFile | undefined => {
  try {
    const size = fileSize(path);
    if (size === undefined) return undefined;
    const folder = NodeFS.realpathSync(attachmentsDir);
    if (NodePath.dirname(NodeFS.realpathSync(path)) !== folder) return undefined;
    NodeFS.accessSync(path, NodeFS.constants.R_OK);
    return { path, size };
  } catch {
    return undefined;
  }
};

/** An attachment's file and the text extracted from it. */
const sourceFiles = (attachmentsDir: string, attachment: ChatAttachment) => {
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  const file = path === null ? undefined : sourceFile(attachmentsDir, path);
  if (file === undefined) return undefined;
  return { file, text: sourceFile(attachmentsDir, `${file.path}.txt`) };
};

const projectKey = (root: string) => normalizeProjectPathForComparison(NodePath.resolve(root));

/** Decides what an import would do, reading both databases and writing neither. */
export const planHistoryImport = Effect.fn("HistoryImport.plan")(function* (input: {
  readonly source: HistorySource;
  readonly stores: SourceStores;
  /** Only threads of projects at these folders, or every project's when empty. */
  readonly projectRoots: ReadonlyArray<string>;
}) {
  const source = openSource(input.stores);
  const findHere = yield* makeFindHere;
  const projects = yield* readProjectRoots;
  const only = new Set(input.projectRoots.map(projectKey));
  const threads: Array<PlannedThread> = [];
  const skipped: Array<SkippedThread> = [];
  const newProjects = new Set<string>();
  const total = { messages: 0, text: 0, attachments: 0, bytes: 0, missing: 0 };

  for (const row of yield* source.threads) {
    const sourceId = ThreadId.make(row.thread_id);
    const skip = (reason: SkipReason, detail?: string) => {
      skipped.push({
        threadId: row.thread_id,
        title: row.title,
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    const root = row.workspace_root;
    if (row.deleted === 1) {
      skip("deletedThere");
      continue;
    }
    if (only.size > 0 && (root === null || !only.has(projectKey(root)))) {
      skip("otherProject");
      continue;
    }
    const here = yield* findHere(sourceId);
    if (here !== undefined) {
      skip(here);
      continue;
    }
    const counts = { messages: 0, text: 0, attachments: 0, bytes: 0, missing: 0 };
    const read = yield* Effect.gen(function* () {
      const thread = yield* source.thread(sourceId);
      if (!isListedThreadLineage(thread.lineage) || thread.delegatedFrom != null) return "nested";
      yield* source.eachPage(sourceId, (messages) =>
        Effect.sync(() => {
          counts.messages += messages.length;
          for (const message of messages) counts.text += Buffer.byteLength(message.text);
          for (const attachment of messages.flatMap((message) => message.attachments)) {
            const files = sourceFiles(input.source.attachmentsDir, attachment);
            if (files === undefined) counts.missing += 1;
            else {
              counts.attachments += 1;
              counts.bytes += files.file.size + (files.text?.size ?? 0);
            }
          }
        }),
      );
      return counts.messages === 0 ? "empty" : undefined;
    }).pipe(Effect.result);
    if (read._tag === "Failure") {
      skip("unreadable", read.failure.message);
      continue;
    }
    if (read.success !== undefined) {
      skip(read.success);
      continue;
    }
    if (root === null) {
      skip("unreadable", "Its project is missing from the source.");
      continue;
    }
    const key = projectKey(root);
    if (!projects.has(key)) {
      if (!isDirectory(root)) {
        skip("missingFolder", root);
        continue;
      }
      newProjects.add(root);
    }
    threads.push({
      sourceId,
      title: row.title,
      projectTitle: row.project_title ?? NodePath.basename(root),
      workspaceRoot: root,
    });
    total.messages += counts.messages;
    total.text += counts.text;
    total.attachments += counts.attachments;
    total.bytes += counts.bytes;
    total.missing += counts.missing;
  }
  return {
    threads,
    skipped,
    newProjects: [...newProjects],
    messageCount: total.messages,
    textBytes: total.text,
    attachmentCount: total.attachments,
    attachmentBytes: total.bytes,
    missingAttachmentCount: total.missing,
  } satisfies HistoryImportPlan;
});

const importedThread = (
  source: OrchestrationV2AppThread,
  projectId: ProjectId,
  maxRuntimeMode: OrchestrationV2AppThread["runtimeMode"] | undefined,
): OrchestrationV2AppThread => {
  const id = importedThreadId(source.id);
  return {
    createdBy: source.createdBy,
    creationSource: "server",
    id,
    projectId,
    title: source.title,
    providerInstanceId: source.providerInstanceId,
    modelSelection: source.modelSelection,
    runtimeMode:
      maxRuntimeMode !== undefined && isRuntimeModeAbove(source.runtimeMode, maxRuntimeMode)
        ? maxRuntimeMode
        : source.runtimeMode,
    interactionMode: source.interactionMode,
    // The source app still owns its worktrees: sharing one would let this app's cleanup delete it.
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    archivedAt: source.archivedAt,
    settledOverride: "settled",
    settledAt: source.settledAt ?? source.updatedAt,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: source.updatedAt,
    deletedAt: null,
  };
};

/** Composer records name the attachments they draw by id. */
const withAttachmentIds = (
  context: OrchestrationMessageContext,
  ids: ReadonlyMap<string, ChatAttachment["id"]>,
): OrchestrationMessageContext => ({
  ...context,
  records: context.records.map((record) => {
    if (record.kind !== "image" && record.kind !== "file") return record;
    const id =
      "attachmentId" in record && typeof record.attachmentId === "string"
        ? ids.get(record.attachmentId)
        : undefined;
    return id === undefined ? record : { ...record, attachmentId: id };
  }) as OrchestrationMessageContext["records"],
});

class AttachmentCopyError extends Schema.TaggedError<AttachmentCopyError>()("AttachmentCopyError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not copy the attachment ${this.path}.`;
  }
}

/**
 * Publishes the whole file under its final name, so an interrupted copy is never taken for one.
 * Returns whether the name is new: a file from an earlier import stays when this thread fails.
 */
const copyAttachmentFile = ({ path, size }: SourceFile, to: string) =>
  Effect.tryPromise({
    try: async () => {
      const present = fileSize(to);
      if (present === size) return false;
      const partial = `${to}.${NodeCrypto.randomUUID()}.part`;
      try {
        await NodeFS.promises.copyFile(path, partial, NodeFS.constants.COPYFILE_FICLONE);
        // A copy keeps the source's mode, and a read-only file could not be deleted on Windows.
        await NodeFS.promises.chmod(partial, 0o600);
        await NodeFS.promises.rename(partial, to);
      } catch (error) {
        await NodeFS.promises.rm(partial, { force: true });
        throw error;
      }
      return present === undefined;
    },
    catch: (cause) => new AttachmentCopyError({ path, cause }),
  });

/**
 * Adds the planned threads. The caller owns this data folder, so no server is running: each thread
 * is one transaction, which an interrupted import leaves out whole for the next run to add.
 */
export const runHistoryImport = Effect.fn("HistoryImport.run")(function* (input: {
  readonly source: HistorySource;
  readonly stores: SourceStores;
  readonly plan: HistoryImportPlan;
  readonly onProgress: (imported: number) => Effect.Effect<void>;
}) {
  const source = openSource(input.stores);
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const projectService = yield* ProjectService.ProjectService;
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const { attachmentsDir, stateDir } = yield* ServerConfig.ServerConfig;

  yield* checkSpace(input.plan, stateDir);

  const findHere = yield* makeFindHere;
  const projects = yield* readProjectRoots;
  const failedProjects = new Map<string, string>();
  const createdProjects: Array<string> = [];
  const skipped = [...input.plan.skipped];
  const total = { threads: 0, messages: 0, attachments: 0, missing: 0 };

  const projectFor = Effect.fn("HistoryImport.projectFor")(function* (planned: PlannedThread) {
    const key = projectKey(planned.workspaceRoot);
    const existing = projects.get(key);
    if (existing !== undefined || failedProjects.has(key)) return existing;
    const created = yield* projectService
      .create({
        commandId: CommandId.make(`command:history-import:${NodeCrypto.randomUUID()}`),
        projectId: ProjectId.make(NodeCrypto.randomUUID()),
        title: planned.projectTitle,
        workspaceRoot: planned.workspaceRoot,
      })
      .pipe(
        Effect.map((project) => {
          createdProjects.push(planned.workspaceRoot);
          return Option.some(project.id);
        }),
        // Another spelling of its folder.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeedSome(conflict.conflictingProjectId),
        }),
        Effect.catch((error) =>
          Effect.sync(() => {
            const cause = "cause" in error ? error.cause : undefined;
            failedProjects.set(key, cause instanceof Error ? cause.message : error.message);
            return Option.none<ProjectId>();
          }),
        ),
      );
    if (Option.isNone(created)) return undefined;
    projects.set(key, created.value);
    return created.value;
  });

  const writeThread = Effect.fn("HistoryImport.writeThread")(function* (
    planned: PlannedThread,
    projectId: ProjectId,
    createdFiles: Array<string>,
  ) {
    const thread = importedThread(
      yield* source.thread(planned.sourceId),
      projectId,
      managedPolicy?.limits?.maxRuntimeMode,
    );
    const counts = { messages: 0, attachments: 0, missing: 0 };
    const eventBase = { threadId: thread.id, providerInstanceId: thread.providerInstanceId };

    // Interruption waits, or a copy could appear after the thread's files were removed.
    const copyFile = (file: SourceFile, to: string) =>
      copyAttachmentFile(file, to).pipe(
        Effect.map((isNew) => {
          if (isNew) createdFiles.push(to);
        }),
        Effect.uninterruptible,
      );

    const importAttachments = Effect.fn("HistoryImport.importAttachments")(function* (
      message: SourceMessage,
    ) {
      const ids = new Map<string, ChatAttachment["id"]>();
      const attachments = yield* Effect.forEach(message.attachments, (attachment) =>
        Effect.gen(function* () {
          // The old id names the old thread, whose deletion removes the files that carry it.
          const imported = {
            ...attachment,
            id: createDeterministicAttachmentId(
              thread.id,
              attachment.id,
              // A file is found by the extension in its id, and an image by trying each kind.
              attachment.type === "file"
                ? attachmentFileExtension(attachment.name)
                : (parseAttachmentFileExtension(attachment.id) ?? undefined),
            ) as ChatAttachment["id"],
          };
          ids.set(attachment.id, imported.id);
          const files = sourceFiles(input.source.attachmentsDir, attachment);
          const to = resolveAttachmentPath({ attachmentsDir, attachment: imported });
          // The message keeps naming a missing file, so the reader sees that there was one.
          if (files === undefined || to === null) {
            counts.missing += 1;
            return imported;
          }
          yield* copyFile(files.file, to);
          if (files.text !== undefined) yield* copyFile(files.text, `${to}.txt`);
          counts.attachments += 1;
          return imported;
        }),
      );
      return {
        ...message,
        attachments,
        ...(message.context === undefined
          ? {}
          : { context: withAttachmentIds(message.context, ids) }),
      };
    });

    yield* sink.write({
      events: [
        {
          ...eventBase,
          id: EventId.make(`${EVENT_PREFIX}:thread:${thread.id}:created`),
          type: "thread.created",
          occurredAt: thread.createdAt,
          payload: thread,
        },
      ],
    });
    yield* source.eachPage(planned.sourceId, (page) =>
      Effect.gen(function* () {
        const messages = yield* Effect.forEach(page, importAttachments);
        if (messages.length === 0) return;
        yield* sink.write({
          events: messages.flatMap((message, index) =>
            ImportedHistory.importedMessageEvents({
              prefix: EVENT_PREFIX,
              threadId: thread.id,
              index: counts.messages + index,
              message,
            }),
          ),
        });
        counts.messages += messages.length;
      }),
    );
    // Messages move the thread's own times; put the source's back.
    yield* sink.write({
      events: [
        {
          ...eventBase,
          id: EventId.make(`${EVENT_PREFIX}:thread:${thread.id}:shell`),
          type: "thread.metadata-updated",
          occurredAt: thread.updatedAt,
          payload: thread,
        },
      ],
    });
    return counts;
  });

  for (const planned of input.plan.threads) {
    const skip = (reason: SkipReason, detail?: string) => {
      skipped.push({
        threadId: planned.sourceId,
        title: planned.title,
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    const writeError = Effect.mapError(
      (cause: unknown) =>
        new HistoryImportWriteError({
          importedThreadCount: total.threads,
          title: planned.title,
          cause,
        }),
    );
    // The database may have changed since the plan was shown.
    const here = yield* findHere(planned.sourceId).pipe(writeError);
    if (here !== undefined) {
      skip(here);
      continue;
    }
    const projectId = yield* projectFor(planned);
    if (projectId === undefined) {
      const key = projectKey(planned.workspaceRoot);
      skip("noProject", failedProjects.get(key) ?? planned.workspaceRoot);
      continue;
    }
    const createdFiles: Array<string> = [];
    // Uninterruptible outside the writing, so an interruption cannot follow the commit and remove
    // the files of a thread that is there.
    const counts = yield* Effect.uninterruptibleMask((restore) =>
      sql
        .withTransaction(restore(writeThread(planned, projectId, createdFiles)))
        .pipe(
          Effect.onError(() =>
            Effect.promise(() =>
              Promise.allSettled(
                createdFiles.map((path) => NodeFS.promises.rm(path, { force: true })),
              ),
            ),
          ),
        ),
    ).pipe(
      Effect.catchIf(isSourceReadError, (error) =>
        Effect.sync(() => {
          skip("unreadable", error.message);
          return undefined;
        }),
      ),
      writeError,
    );
    if (counts === undefined) continue;
    total.threads += 1;
    total.messages += counts.messages;
    total.attachments += counts.attachments;
    total.missing += counts.missing;
    yield* input.onProgress(total.threads);
  }
  return {
    importedThreadCount: total.threads,
    importedMessageCount: total.messages,
    copiedAttachmentCount: total.attachments,
    missingAttachmentCount: total.missing,
    createdProjects,
    skipped,
  } satisfies HistoryImportResult;
});

// A message is stored in two events, two projections and the search index, each with its own rows.
const BYTES_PER_MESSAGE = 4 * 1024;
const COPIES_OF_TEXT = 10;

const checkSpace = Effect.fn("HistoryImport.checkSpace")(function* (
  plan: HistoryImportPlan,
  directory: string,
) {
  const neededBytes =
    plan.attachmentBytes + plan.messageCount * BYTES_PER_MESSAGE + plan.textBytes * COPIES_OF_TEXT;
  const freeBytes = freeBytesOf(directory);
  if (freeBytes < neededBytes) {
    return yield* new HistoryImportSpaceError({ neededBytes, freeBytes, directory });
  }
});
