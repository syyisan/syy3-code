import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type {
  VcsError,
  VcsInitInput,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts";
import { CheckpointRef } from "@t3tools/contracts";
import * as VcsProcess from "./VcsProcess.ts";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
  /**
   * A checkpoint about to be restored. Files on disk that its restore would replace are captured
   * even when they are ignored, and the capture fails if there are too many of them.
   */
  readonly beforeRestoring?: CheckpointRef;
  /** Called with each submodule's folder before its own capture, which may fail. */
  readonly onSubmodule?: (cwd: string) => void;
  /** A slow first add can prepare blobs for a future snapshot without publishing a checkpoint. */
  readonly onStagingTimeout?: (prepare: Effect.Effect<void, VcsError>) => void;
}

/**
 * A turn's range as its capture found it, so summarizing it need not ask Git again. Commits, not
 * refs: a later capture cannot move them.
 */
export interface VcsCheckpointRange {
  /** Where the turn started: the previous checkpoint, or its turn start after a branch switch. */
  readonly from: string;
  /** The checkpoint just captured. */
  readonly to: string;
  /** `from`'s commit time, in epoch seconds. */
  readonly fromCapturedAt: string;
  /** The HEAD `from` and `to` recorded as first parent; empty for none. */
  readonly startHead: string;
  readonly endHead: string;
  /** `to` holds the same files as `from`, so the turn changed nothing. */
  readonly unchanged: boolean;
}

export interface VcsCaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch milliseconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
  readonly externalIgnoreFingerprint?: string | null;
}

export interface VcsSubmoduleLeft {
  readonly cwd: string;
  /** False if it may be half restored, so the snapshots are the only copy of how it was. */
  readonly intact: boolean;
}

export interface VcsRestorePreparation {
  readonly commit: string;
  readonly prefix: string;
  readonly keepUntracked: boolean;
  readonly candidates: ReadonlyArray<string>;
  readonly unstaged: ReadonlyArray<{ readonly oid: string; readonly quoted: string }>;
  readonly submodules?: ReadonlyMap<string, VcsRestorePreparation>;
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /**
   * Checkpoints that can bring back what the restore removes. An untracked file none of them has,
   * such as one no snapshot could read, then stays. Left out, every untracked file goes.
   */
  readonly recoverableFrom?: ReadonlyArray<CheckpointRef>;
  /**
   * The checkpoint of how the folder is now. Files that stay and that its `.gitignore`s hid stay
   * hidden: the `.gitignore`s above them are left as they are instead of restored. Files the
   * restore leaves as they were stay staged, and assume-unchanged and skip-worktree flags stay.
   */
  readonly keepIgnoreRulesOf?: CheckpointRef;
  /** Called for each submodule that keeps changes the restore should have undone. */
  readonly onSubmoduleLeft?: (left: VcsSubmoduleLeft) => void;
  readonly onUntrackedKept?: (count: number) => void;
  readonly prepared?: VcsRestorePreparation;
}

/**
 * The operation of a `VcsUnsupportedOperationError` for a restore that would lose files. Its detail
 * is written for the user and says what to move or rename.
 */
export const RESTORE_REFUSED_OPERATION = "GitVcsDriver.checkpoints.refuseRestore";

export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsClearCheckpointRefsInput {
  readonly cwd: string;
  /** Without a trailing slash. */
  readonly prefixes: ReadonlyArray<string>;
}

export interface VcsCheckpointOps {
  readonly prepareCheckpoint?: (cwd: string) => Effect.Effect<void>;
  /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
  ) => Effect.Effect<VcsCheckpointRange | null, VcsError>;
  /**
   * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
   * Null otherwise. One status, where a capture stages the whole worktree.
   */
  readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, VcsError>;
  /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
  readonly captureHeadCheckpoint: (
    input: VcsCaptureHeadCheckpointInput,
  ) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  /** When the snapshot the ref names was committed, in epoch milliseconds. Null without the ref. */
  readonly checkpointCommittedAt: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead" | "excludePaths">,
  ) => Effect.Effect<number | null, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too, keeping an existing one. False, copying
   * nothing, unless the folder is clean on the HEAD and files the source recorded, and holds no
   * populated submodules (their own refs).
   */
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range">,
  ) => Effect.Effect<boolean, VcsError>;
  /** Every path the checkpoint has below `cwd`, relative to it with `/` separators. */
  readonly listCheckpointPaths: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead" | "excludePaths">,
  ) => Effect.Effect<ReadonlySet<string>, VcsError>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  readonly readExternalIgnoreFingerprint?: (cwd: string) => Effect.Effect<string | null>;
  readonly prepareRestore?: (
    input: Pick<VcsRestoreCheckpointInput, "cwd" | "checkpointRef" | "excludePaths">,
  ) => Effect.Effect<VcsRestorePreparation | undefined, VcsError>;
  /** Refuses a rewind when another process already holds the index lock. */
  readonly checkRestoreIndex?: (cwd: string) => Effect.Effect<void, VcsError>;
  /**
   * Copies what is staged in the folder and its submodules for the scope's lifetime, and returns
   * how to stage it again. Checkpoints record files only, and putting a failed restore back unstages everything.
   * What is staged by then in the repository's other folders, `excludePaths` included, stays.
   */
  readonly snapshotIndex: (
    input: Pick<VcsRestoreCheckpointInput, "cwd" | "excludePaths">,
  ) => Effect.Effect<Effect.Effect<void, VcsError>, VcsError, Scope.Scope>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
  /**
   * Deletes every ref named by or below these prefixes, in populated submodules too. Unlike
   * `deleteCheckpointRefs` it fails unless all of them are gone.
   */
  readonly clearCheckpointRefs: (
    input: VcsClearCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
}

export class VcsDriver extends Context.Service<
  VcsDriver,
  {
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    readonly checkpoints: VcsCheckpointOps;
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
    readonly listWorkspaceFiles: (
      cwd: string,
    ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
    readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
    readonly filterIgnoredPaths: (
      cwd: string,
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
  }
>()("t3/vcs/VcsDriver") {}
