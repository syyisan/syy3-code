import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AgentSessionSource = Schema.Literals(["claudeAgent", "codex", "pi"]);
export type AgentSessionSource = typeof AgentSessionSource.Type;

export const AgentSessionImportSource = Schema.Struct({
  provider: AgentSessionSource,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: TrimmedNonEmptyString,
  filePath: TrimmedNonEmptyString,
  size: NonNegativeInt,
  mtimeMs: Schema.NullOr(Schema.Number),
  device: Schema.Number,
  // A decimal string keeps file IDs above 2^53 (common on NTFS) exact. Older
  // records stored a number.
  inode: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
  birthtimeMs: Schema.NullOr(Schema.Number),
});
export type AgentSessionImportSource = typeof AgentSessionImportSource.Type;

export const AgentSessionScanInput = Schema.Struct({});
export type AgentSessionScanInput = typeof AgentSessionScanInput.Type;

export const AgentSessionProjectGit = Schema.Struct({
  remoteKey: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(Schema.String),
});
export type AgentSessionProjectGit = typeof AgentSessionProjectGit.Type;

export const AgentSessionProjectCandidate = Schema.Struct({
  path: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  sources: Schema.Array(AgentSessionSource),
  threadCount: NonNegativeInt,
  lastActiveAt: Schema.NullOr(IsoDateTime),
  alreadyImported: Schema.Boolean,
  // Imported threads the user deleted. Absent on servers that cannot restore them.
  deletedThreadCount: Schema.optionalKey(NonNegativeInt),
  git: Schema.optionalKey(Schema.NullOr(AgentSessionProjectGit)),
});
export type AgentSessionProjectCandidate = typeof AgentSessionProjectCandidate.Type;

export const AgentSessionScanResult = Schema.Struct({
  candidates: Schema.Array(AgentSessionProjectCandidate),
  scannedAt: IsoDateTime,
  truncated: Schema.optional(Schema.Boolean),
});
export type AgentSessionScanResult = typeof AgentSessionScanResult.Type;

export const AgentSessionImportInput = Schema.Struct({
  projectId: ProjectId,
  expectedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
});
export type AgentSessionImportInput = typeof AgentSessionImportInput.Type;

export class AgentSessionImportProjectNotFoundError extends Schema.TaggedError<AgentSessionImportProjectNotFoundError>()(
  "AgentSessionImportProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project '${this.projectId}' does not exist.`;
  }
}

export class AgentSessionImportProjectChangedError extends Schema.TaggedError<AgentSessionImportProjectChangedError>()(
  "AgentSessionImportProjectChangedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project '${this.projectId}' changed directories. Scan for projects again before importing history.`;
  }
}

export const AgentSessionImportResult = Schema.Struct({
  importedCount: NonNegativeInt,
  skippedCount: NonNegativeInt,
});
export type AgentSessionImportResult = typeof AgentSessionImportResult.Type;

export const AgentSessionListDeletedInput = Schema.Struct({ projectId: ProjectId });
export type AgentSessionListDeletedInput = typeof AgentSessionListDeletedInput.Type;

/** A deleted import whose transcript is still there; the title is read from that transcript. */
export const AgentSessionDeletedThread = Schema.Struct({
  threadId: ThreadId,
  provider: AgentSessionSource,
  title: Schema.String,
  updatedAt: IsoDateTime,
});
export type AgentSessionDeletedThread = typeof AgentSessionDeletedThread.Type;

export const AgentSessionListDeletedResult = Schema.Struct({
  threads: Schema.Array(AgentSessionDeletedThread),
  // Deleted imports left out because the worktree they ran in is gone.
  worktreeMissingCount: Schema.optionalKey(NonNegativeInt),
});
export type AgentSessionListDeletedResult = typeof AgentSessionListDeletedResult.Type;

export const AgentSessionRestoreInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type AgentSessionRestoreInput = typeof AgentSessionRestoreInput.Type;

export const AgentSessionRestoreResult = Schema.Struct({ threadId: ThreadId });
export type AgentSessionRestoreResult = typeof AgentSessionRestoreResult.Type;

const RESTORE_FAILURES = {
  "not-deleted": "is not a deleted import of this project",
  "transcript-missing": "has no recent transcript to restore from",
  "worktree-missing": "ran in a worktree that no longer exists",
  "still-deleting":
    "is still being deleted, a fork still shows it, or its file snapshots from before the deletion could not be removed",
  "in-use": "belongs to a session another thread already uses",
} as const;

export class AgentSessionRestoreError extends Schema.TaggedError<AgentSessionRestoreError>()(
  "AgentSessionRestoreError",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "not-deleted",
      "transcript-missing",
      "worktree-missing",
      "still-deleting",
      "in-use",
    ]),
  },
) {
  override get message(): string {
    return `Thread '${this.threadId}' ${RESTORE_FAILURES[this.reason]}.`;
  }
}

export class AgentSessionScanError extends Schema.TaggedError<AgentSessionScanError>()(
  "AgentSessionScanError",
  {
    operation: Schema.Literals(["read-settings", "read-projects"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to scan agent sessions during ${this.operation}.`;
  }
}
